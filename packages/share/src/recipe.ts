import { z } from 'zod'

// The recipe as it is shared. Field names and values match the firmware's
// firmware/data/recipes.json, the app's packages/recipes (recipe.ts) and the
// protocol, so a recipe goes from the phone to the site and back unchanged.
// Keep the three in step.

export const FILMS = [
  'Provia',
  'Velvia',
  'Astia',
  'Pro Neg Hi',
  'Pro Neg Std',
  'Monochrome',
  'Mono+Ye',
  'Mono+R',
  'Mono+G',
  'Sepia',
  'Classic Chrome',
  'Acros',
  'Acros+Ye',
  'Acros+R',
  'Acros+G',
  'Eterna',
  'Classic Neg',
  'Eterna Bleach',
  'Nostalgic Neg',
  'Reala Ace',
] as const

export const GRAINS = ['off', 'weak-small', 'strong-small', 'weak-large', 'strong-large'] as const
export const LEVELS = ['off', 'weak', 'strong'] as const
export const WB_MODES = [
  'auto',
  'auto-white',
  'auto-ambience',
  'daylight',
  'shade',
  'incandescent',
  'fluor1',
  'fluor2',
  'fluor3',
  'underwater',
] as const
export const DR_PRIORITIES = ['off', 'weak', 'strong', 'auto'] as const

/** A number in [min, max] that lands on a multiple of step from min (highlight and shadow go in halves). */
const stepped = (min: number, max: number, step: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .refine((v) => Math.abs(Math.round((v - min) / step) * step - (v - min)) < 1e-9, {
      message: `must be in steps of ${step}`,
    })

/** ISO values the X-M5 offers, extended range included (ISO_STEPS in packages/recipes). */
export const ISO_STEPS = [
  64, 80, 100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200,
  4000, 5000, 6400, 8000, 10000, 12800, 25600, 51200,
] as const

const isoValue = z
  .number()
  .refine((v) => ISO_STEPS.some((s) => s === v), { message: 'must be an ISO the camera offers' })

/** EV in the camera's 1/3 stops, stored with two decimals (0.33, 0.67), like snapEv in the app. */
const evValue = z
  .number()
  .min(-5)
  .max(5)
  .refine((v) => Math.round(Math.round(v * 3) * (100 / 3)) / 100 === v, {
    message: 'must be in 1/3 stops (0.33, 0.67)',
  })

export const shootingSchema = z.strictObject({
  iso: z
    .strictObject({
      auto: z.boolean(),
      min: isoValue.optional(),
      max: isoValue.optional(),
    })
    .refine((i) => i.auto || i.min !== undefined, { message: 'a fixed ISO needs a value (min)' })
    .refine((i) => i.min === undefined || i.max === undefined || i.min <= i.max, {
      message: 'min must not be above max',
    })
    .optional(),
  ev: z
    .tuple([evValue, evValue])
    .refine(([from, to]) => from <= to, { message: 'from must not be above to' })
    .optional(),
  dr_priority: z.enum(DR_PRIORITIES).optional(),
})

export const recipeSchema = z.strictObject({
  // No line breaks or other control characters: the name goes into the app's
  // line-based import text (appImportLink).
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((v) => !/[\p{Cc}\u2028\u2029]/u.test(v), { message: 'must be one line of text' }),
  film: z.enum(FILMS),
  grain: z.enum(GRAINS).optional(),
  color_chrome: z.enum(LEVELS).optional(),
  fx_blue: z.enum(LEVELS).optional(),
  wb: z.union([z.enum(WB_MODES), stepped(2500, 10000, 10)]).optional(),
  wb_shift: z.tuple([z.number().int().min(-9).max(9), z.number().int().min(-9).max(9)]).optional(),
  dr: z.union([z.literal(0), z.literal(100), z.literal(200), z.literal(400)]).optional(),
  highlight: stepped(-2, 4, 0.5).optional(),
  shadow: stepped(-2, 4, 0.5).optional(),
  color: z.number().int().min(-4).max(4).optional(),
  sharpness: z.number().int().min(-4).max(4).optional(),
  nr: z.number().int().min(-4).max(4).optional(),
  clarity: z.number().int().min(-5).max(5).optional(),
  shoot: shootingSchema.optional(),
})

export type Recipe = z.infer<typeof recipeSchema>
