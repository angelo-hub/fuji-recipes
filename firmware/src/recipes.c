#include "recipes.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "cJSON.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"

static const char *TAG = "recipes";

extern const char recipes_json_start[] asm("_binary_recipes_json_start");

static fuji_recipe_t s_list[RECIPES_MAX];
static int s_count;
static uint32_t s_rev;
static SemaphoreHandle_t s_lock; // s_list and s_count: the UI reads them while Bluetooth replaces them

// The list as last stored, so library.get returns what the app sent (names in
// full, tone values as given). NULL = the embedded recipes.json.
static char *s_json;

#define NVS_NS "library"
#define NVS_JSON "json"
#define NVS_REV "rev"

typedef struct { const char *name; uint16_t code; } word_t;

static const word_t FILMS[] = {
    {"provia", 1},        {"velvia", 2},          {"astia", 3},          {"pro neg hi", 4},
    {"pro neg std", 5},   {"monochrome", 6},      {"mono+ye", 7},        {"mono+r", 8},
    {"mono+g", 9},        {"sepia", 10},          {"classic chrome", 11}, {"acros", 12},
    {"acros+ye", 13},     {"acros+r", 14},        {"acros+g", 15},       {"eterna", 16},
    {"classic neg", 17},  {"eterna bleach", 18},  {"eterna bleach bypass", 18},
    {"nostalgic neg", 19}, {"reala ace", 20},
};

static const word_t WBS[] = {
    {"auto", 0x0002},     {"auto-white", 0x8020}, {"auto-ambience", 0x8021}, {"daylight", 0x0004},
    {"incandescent", 0x0006}, {"underwater", 0x0008}, {"fluor1", 0x8001}, {"fluor2", 0x8002},
    {"fluor3", 0x8003},   {"shade", 0x8006},
};

// Each field reader leaves *out alone when the field is missing (or null) and
// returns false when it is present but malformed, so defaults only fill gaps.
static const cJSON *field(const cJSON *o, const char *k)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsNull(v) ? NULL : v;
}

// A number in min..max on a whole multiple of step (steps of 0.5 and 1 here).
static bool on_step(double v, double min, double max, double step)
{
    if (v < min || v > max) return false;
    double n = (v - min) / step;
    return fabs(n - round(n)) < 1e-6;
}

static bool num_field(const cJSON *o, const char *k, double min, double max, double step, double *out)
{
    const cJSON *v = field(o, k);
    if (!v) return true;
    if (!cJSON_IsNumber(v) || !on_step(v->valuedouble, min, max, step)) {
        ESP_LOGW(TAG, "%s must be %g..%g in steps of %g", k, min, max, step);
        return false;
    }
    *out = v->valuedouble;
    return true;
}

static int16_t x10(double v) { return (int16_t)lround(v * 10); }

static const word_t LEVELS[] = {{"off", 1}, {"weak", 2}, {"strong", 3}};
static const word_t GRAINS[] = {
    {"off", 1}, {"weak-small", 2}, {"weak", 2}, {"strong-small", 3}, {"strong", 3}, {"weak-large", 4}, {"strong-large", 5},
};

static bool word_field(const cJSON *o, const char *k, const word_t *words, size_t n, uint16_t *out)
{
    const cJSON *v = field(o, k);
    if (!v) return true;
    if (cJSON_IsString(v))
        for (size_t i = 0; i < n; i++)
            if (!strcasecmp(v->valuestring, words[i].name)) {
                *out = words[i].code;
                return true;
            }
    ESP_LOGW(TAG, "%s is not one of the known values", k);
    return false;
}

bool recipes_parse(const cJSON *o, fuji_recipe_t *r)
{
    memset(r, 0, sizeof(*r));
    if (!cJSON_IsObject(o)) return false;
    const cJSON *namej = cJSON_GetObjectItemCaseSensitive(o, "name");
    const cJSON *filmj = cJSON_GetObjectItemCaseSensitive(o, "film");
    if (!cJSON_IsString(namej) || !cJSON_IsString(filmj)) return false;
    const char *name = namej->valuestring, *film = filmj->valuestring;
    strlcpy(r->name, name, sizeof(r->name));
    for (size_t i = 0; i < sizeof(FILMS) / sizeof(FILMS[0]); i++)
        if (!strcasecmp(film, FILMS[i].name)) r->film_sim = FILMS[i].code;
    if (!r->film_sim) {
        ESP_LOGW(TAG, "%s: unknown film '%s'", name, film);
        return false;
    }
    r->grain = r->color_chrome = r->fx_blue = 1;
    if (!word_field(o, "grain", GRAINS, sizeof(GRAINS) / sizeof(GRAINS[0]), &r->grain)) return false;
    if (!word_field(o, "color_chrome", LEVELS, 3, &r->color_chrome)) return false;
    if (!word_field(o, "fx_blue", LEVELS, 3, &r->fx_blue)) return false;

    const cJSON *wb = field(o, "wb");
    r->wb = FUJI_WB_AUTO;
    if (cJSON_IsNumber(wb)) {
        if (!on_step(wb->valuedouble, 2500, 10000, 10)) {
            ESP_LOGW(TAG, "%s: wb %gK is outside 2500..10000K", name, wb->valuedouble);
            return false;
        }
        r->wb = FUJI_WB_KELVIN;
        r->kelvin = (uint16_t)wb->valueint;
    } else if (wb) {
        if (!word_field(o, "wb", WBS, sizeof(WBS) / sizeof(WBS[0]), &r->wb)) return false;
    }
    const cJSON *shift = field(o, "wb_shift");
    if (shift) {
        const cJSON *red = cJSON_GetArrayItem(shift, 0), *blue = cJSON_GetArrayItem(shift, 1);
        if (!cJSON_IsArray(shift) || cJSON_GetArraySize(shift) != 2 || !cJSON_IsNumber(red) || !cJSON_IsNumber(blue) ||
            !on_step(red->valuedouble, -9, 9, 1) || !on_step(blue->valuedouble, -9, 9, 1)) {
            ESP_LOGW(TAG, "%s: wb_shift must be [red, blue], each -9..9", name);
            return false;
        }
        r->wb_r = (int16_t)red->valueint;
        r->wb_b = (int16_t)blue->valueint;
    }
    const cJSON *dr = field(o, "dr");
    if (dr) {
        int d = cJSON_IsNumber(dr) ? dr->valueint : -1;
        if (!cJSON_IsNumber(dr) || dr->valuedouble != d || (d != 0 && d != 100 && d != 200 && d != 400)) {
            ESP_LOGW(TAG, "%s: dr must be 100, 200 or 400", name);
            return false;
        }
        r->dr = (uint16_t)d;
    }
    double highlight = 0, shadow = 0, color = 0, sharpness = 0, nr = 0, clarity = 0;
    if (!num_field(o, "highlight", -2, 4, 0.5, &highlight) || !num_field(o, "shadow", -2, 4, 0.5, &shadow) ||
        !num_field(o, "color", -4, 4, 1, &color) || !num_field(o, "sharpness", -4, 4, 1, &sharpness) ||
        !num_field(o, "nr", -4, 4, 1, &nr) || !num_field(o, "clarity", -5, 5, 1, &clarity))
        return false;
    r->highlight = x10(highlight);
    r->shadow = x10(shadow);
    r->color = x10(color);
    r->sharpness = x10(sharpness);
    r->nr = (int16_t)lround(nr);
    r->clarity = x10(clarity);
    return true;
}

// Fills the list from a JSON array; returns how many parsed. The new list is
// built aside and swapped in under the lock, so the menu never sees half of it.
static int load_array(const cJSON *arr)
{
    static fuji_recipe_t next[RECIPES_MAX];
    const cJSON *it;
    int n = 0;
    cJSON_ArrayForEach(it, arr)
    {
        if (n >= RECIPES_MAX) break;
        if (recipes_parse(it, &next[n])) n++;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memcpy(s_list, next, sizeof(next[0]) * n);
    s_count = n;
    xSemaphoreGive(s_lock);
    return n;
}

// Reads the list the app stored, if any. Returns the JSON text (caller frees).
static char *nvs_load(void)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) != ESP_OK) return NULL;
    nvs_get_u32(h, NVS_REV, &s_rev);
    size_t len = 0;
    char *text = NULL;
    if (nvs_get_blob(h, NVS_JSON, NULL, &len) == ESP_OK && len > 0) {
        text = malloc(len + 1);
        if (text && nvs_get_blob(h, NVS_JSON, text, &len) == ESP_OK) {
            text[len] = 0;
        } else {
            free(text);
            text = NULL;
        }
    }
    nvs_close(h);
    return text;
}

int recipes_load(void)
{
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    char *stored = nvs_load();
    if (stored) {
        cJSON *arr = cJSON_Parse(stored);
        if (cJSON_IsArray(arr)) {
            load_array(arr);
            s_json = stored;
            cJSON_Delete(arr);
            ESP_LOGI(TAG, "loaded %d recipes from the app (rev %lu)", s_count, (unsigned long)s_rev);
            return s_count;
        }
        cJSON_Delete(arr);
        free(stored);
        ESP_LOGW(TAG, "stored library is not valid JSON, using the built-in recipes");
    }
    cJSON *root = cJSON_Parse(recipes_json_start);
    if (!root) {
        ESP_LOGE(TAG, "recipes.json is not valid JSON");
        return 0;
    }
    load_array(cJSON_GetObjectItemCaseSensitive(root, "recipes"));
    cJSON_Delete(root);
    ESP_LOGI(TAG, "loaded %d built-in recipes", s_count);
    return s_count;
}

uint32_t recipes_rev(void) { return s_rev; }

esp_err_t recipes_replace(const cJSON *array, char *err, size_t errlen)
{
    if (!cJSON_IsArray(array)) {
        snprintf(err, errlen, "recipes must be a list");
        return ESP_ERR_INVALID_ARG;
    }
    int n = cJSON_GetArraySize(array);
    if (n > RECIPES_MAX) {
        snprintf(err, errlen, "at most %d recipes fit on the remote", RECIPES_MAX);
        return ESP_ERR_INVALID_SIZE;
    }
    static fuji_recipe_t tmp;
    for (int i = 0; i < n; i++) {
        if (!recipes_parse(cJSON_GetArrayItem(array, i), &tmp)) {
            snprintf(err, errlen, "recipe %d is not valid", i + 1);
            return ESP_ERR_INVALID_ARG;
        }
    }
    char *text = cJSON_PrintUnformatted(array);
    if (!text) {
        snprintf(err, errlen, "out of memory");
        return ESP_ERR_NO_MEM;
    }
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (e == ESP_OK) {
        e = nvs_set_blob(h, NVS_JSON, text, strlen(text));
        if (e == ESP_OK) e = nvs_set_u32(h, NVS_REV, s_rev + 1);
        if (e == ESP_OK) e = nvs_commit(h);
        nvs_close(h);
    }
    if (e != ESP_OK) {
        free(text);
        snprintf(err, errlen, "could not save: %s", esp_err_to_name(e));
        return e;
    }
    s_rev++;
    load_array(array);
    free(s_json);
    s_json = text;
    ESP_LOGI(TAG, "library replaced: %d recipes (rev %lu)", s_count, (unsigned long)s_rev);
    return ESP_OK;
}

cJSON *recipes_to_json_array(void)
{
    if (s_json) {
        cJSON *arr = cJSON_Parse(s_json);
        if (arr) return arr;
    }
    cJSON *arr = cJSON_CreateArray();
    for (int i = 0; i < s_count; i++) cJSON_AddItemToArray(arr, recipe_to_json(&s_list[i]));
    return arr;
}

static const char *film_json_name(uint16_t code)
{
    static const char *NAMES[] = {
        NULL,         "Provia",        "Velvia",        "Astia",   "Pro Neg Hi", "Pro Neg Std", "Monochrome",
        "Mono+Ye",    "Mono+R",        "Mono+G",        "Sepia",   "Classic Chrome", "Acros",   "Acros+Ye",
        "Acros+R",    "Acros+G",       "Eterna",        "Classic Neg", "Eterna Bleach", "Nostalgic Neg", "Reala Ace",
    };
    return code < sizeof(NAMES) / sizeof(NAMES[0]) ? NAMES[code] : NULL;
}

cJSON *recipe_to_json(const fuji_recipe_t *r)
{
    static const char *LEVEL[] = {"off", "off", "weak", "strong"};
    static const char *GRAIN[] = {"off", "off", "weak-small", "strong-small", "weak-large", "strong-large", "off", "off"};
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "name", r->name);
    const char *film = film_json_name(r->film_sim);
    cJSON_AddStringToObject(o, "film", film ? film : "?");
    cJSON_AddStringToObject(o, "grain", r->grain < 8 ? GRAIN[r->grain] : "off");
    bool mono = fuji_is_mono(r->film_sim);
    if (!mono) {
        cJSON_AddStringToObject(o, "color_chrome", r->color_chrome < 4 ? LEVEL[r->color_chrome] : "off");
        cJSON_AddStringToObject(o, "fx_blue", r->fx_blue < 4 ? LEVEL[r->fx_blue] : "off");
    }
    if (r->wb == FUJI_WB_KELVIN) {
        cJSON_AddNumberToObject(o, "wb", r->kelvin);
    } else {
        const char *wb = "auto";
        for (size_t i = 0; i < sizeof(WBS) / sizeof(WBS[0]); i++)
            if (WBS[i].code == r->wb) wb = WBS[i].name;
        cJSON_AddStringToObject(o, "wb", wb);
    }
    if (!mono) {
        int shift[2] = {r->wb_r, r->wb_b};
        cJSON_AddItemToObject(o, "wb_shift", cJSON_CreateIntArray(shift, 2));
    }
    if (r->dr) cJSON_AddNumberToObject(o, "dr", r->dr);
    cJSON_AddNumberToObject(o, "highlight", r->highlight / 10.0);
    cJSON_AddNumberToObject(o, "shadow", r->shadow / 10.0);
    if (!mono) cJSON_AddNumberToObject(o, "color", r->color / 10.0);
    cJSON_AddNumberToObject(o, "sharpness", r->sharpness / 10.0);
    cJSON_AddNumberToObject(o, "nr", r->nr);
    cJSON_AddNumberToObject(o, "clarity", r->clarity / 10.0);
    return o;
}

int recipes_count(void) { return s_count; }

bool recipes_copy(int i, fuji_recipe_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool ok = i >= 0 && i < s_count;
    if (ok) *out = s_list[i];
    xSemaphoreGive(s_lock);
    return ok;
}
