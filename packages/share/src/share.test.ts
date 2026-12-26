import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { importRecipeText, ISO_STEPS as APP_ISO_STEPS } from '@fuji-sync/recipes'
import {
  appImportLink,
  describeSettings,
  ISO_STEPS,
  publishRequestSchema,
  recipeSchema,
  summarizeSettings,
} from './index.ts'

const firmwareRecipes = JSON.parse(
  readFileSync(new URL('../../../firmware/data/recipes.json', import.meta.url), 'utf8'),
) as { recipes: unknown[] }

describe('recipeSchema', () => {
  it('accepts every built-in firmware recipe', () => {
    for (const r of firmwareRecipes.recipes) expect(recipeSchema.parse(r)).toEqual(r)
  })

  it('takes highlight and shadow in halves only', () => {
    const base = { name: 'x', film: 'Provia' }
    expect(recipeSchema.safeParse({ ...base, highlight: 1.5 }).success).toBe(true)
    expect(recipeSchema.safeParse({ ...base, highlight: 1.25 }).success).toBe(false)
    expect(recipeSchema.safeParse({ ...base, shadow: 5 }).success).toBe(false)
  })

  it('takes a Kelvin white balance in range', () => {
    const base = { name: 'x', film: 'Provia' }
    expect(recipeSchema.safeParse({ ...base, wb: 5200 }).success).toBe(true)
    expect(recipeSchema.safeParse({ ...base, wb: 20000 }).success).toBe(false)
  })

  it('rejects fields it does not know', () => {
    expect(recipeSchema.safeParse({ name: 'x', film: 'Provia', gps: '1,2' }).success).toBe(false)
  })
})

describe('publishRequestSchema', () => {
  it('normalizes tags', () => {
    const r = publishRequestSchema.parse({
      settings: { system: 'fujifilm', recipe: { name: 'x', film: 'Velvia' } },
      tags: ['  Golden Hour '],
    })
    expect(r.tags).toEqual(['golden hour'])
  })

  it('takes a look for other cameras, with a title', () => {
    const look = {
      system: 'nikon',
      look: { base: 'Flexible Color', settings: [{ label: 'Contrast', value: '+1' }] },
    }
    expect(publishRequestSchema.safeParse({ settings: look }).success).toBe(false)
    const r = publishRequestSchema.parse({ settings: look, title: 'Kodak-ish' })
    expect(describeSettings(r.settings)).toEqual([
      { label: 'Picture Control', value: 'Flexible Color' },
      { label: 'Contrast', value: '+1' },
    ])
    expect(summarizeSettings(r.settings)).toBe('Nikon · Flexible Color')
  })

  it('keeps Fujifilm recipes strict and other systems out of the Fujifilm shape', () => {
    const fujiLook = { system: 'fujifilm', look: { base: 'Velvia', settings: [] } }
    expect(publishRequestSchema.safeParse({ settings: fujiLook, title: 't' }).success).toBe(false)
    const nikonRecipe = { system: 'nikon', recipe: { name: 'x', film: 'Velvia' } }
    expect(publishRequestSchema.safeParse({ settings: nikonRecipe, title: 't' }).success).toBe(
      false,
    )
  })
})

describe('format', () => {
  it('describes a recipe the way the app does', async () => {
    const { describe: rows, summary } = await import('./format.ts')
    const r = recipeSchema.parse(firmwareRecipes.recipes[0])
    expect(summary(r)).toBe('Classic Chrome · Auto R+2 B-4 · DR400')
    expect(rows(r).find((l) => l.label === 'Highlight')?.value).toBe('-1')
  })
})

describe('appImportLink', () => {
  const textOf = (link: string) => decodeURIComponent(link.slice(link.indexOf('text=') + 5))

  it("round-trips through the app's importer, shooting notes included", () => {
    const r = recipeSchema.parse({
      name: 'Night & <Day>',
      film: 'Classic Chrome',
      wb: 5200,
      wb_shift: [2, -4],
      dr: 400,
      highlight: -1.5,
      shoot: { iso: { auto: true, min: 320, max: 6400 }, ev: [-0.67, 0.33], dr_priority: 'auto' },
    })
    const { recipe } = importRecipeText(textOf(appImportLink(r)))
    expect(recipe?.name).toBe('Night & <Day>')
    expect(recipe?.film).toBe('Classic Chrome')
    expect(recipe?.wb).toBe(5200)
    expect(recipe?.shoot).toEqual(r.shoot)
  })

  it('keeps a name from adding settings', () => {
    const r = recipeSchema.parse({ name: 'x&#10;Film Simulation: Velvia', film: 'Provia' })
    const { recipe } = importRecipeText(textOf(appImportLink(r)))
    expect(recipe?.film).toBe('Provia')
    expect(
      recipeSchema.safeParse({ name: 'x\nFilm Simulation: Velvia', film: 'Provia' }).success,
    ).toBe(false)
  })

  it('validates shooting notes and Kelvin like the app', () => {
    expect(ISO_STEPS).toEqual(APP_ISO_STEPS)
    const base = { name: 'x', film: 'Provia' }
    const ok = (extra: object) => recipeSchema.safeParse({ ...base, ...extra }).success
    expect(ok({ wb: 2501 })).toBe(false)
    expect(ok({ wb: 5210 })).toBe(true)
    expect(ok({ shoot: { iso: { auto: false } } })).toBe(false)
    expect(ok({ shoot: { iso: { auto: true, min: 65 } } })).toBe(false)
    expect(ok({ shoot: { iso: { auto: true, min: 6400, max: 320 } } })).toBe(false)
    expect(ok({ shoot: { ev: [0.1, 0.1] } })).toBe(false)
    expect(ok({ shoot: { ev: [0.67, -0.33] } })).toBe(false)
    expect(ok({ shoot: { iso: { auto: false, min: 400 }, ev: [-1.33, -1.33] } })).toBe(true)
  })
})
