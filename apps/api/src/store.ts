import {
  and,
  arrayContains,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { baseOf } from '@fuji/share'
import type {
  ImageSubject,
  PublishRequest,
  QuotaKind,
  RecipeSort,
  ReviewRequest,
  SharedImage,
  SharedRecipe,
  SharedReview,
  UpdateRequest,
} from '@fuji/share'
import type { Db } from './db/client.ts'
import {
  images,
  libraryAdds,
  pendingDeletions,
  uploadClaims,
  quotaUsage,
  recipes,
  reports,
  reviews,
} from './db/schema.ts'
import { hashToken, newId } from './ids.ts'

type RecipeRow = typeof recipes.$inferSelect
type ImageRow = typeof images.$inferSelect
type ReviewRow = typeof reviews.$inferSelect

export interface ListQuery {
  system?: string
  base?: string
  tag?: string
  sort?: RecipeSort
  cursor?: string
  limit: number
}

/**
 * Bayesian average × 1000: the mean pulled towards PRIOR_MEAN as if every
 * recipe started with PRIOR_WEIGHT reviews of that rating. A recipe needs
 * several good reviews to outrank one with many.
 */
const PRIOR_MEAN = 3
const PRIOR_WEIGHT = 5

/** Sort columns for each list order; the id breaks ties so the cursor is exact. */
const SORTS: Record<RecipeSort, PgColumn> = {
  new: recipes.createdAt,
  popular: recipes.libraryCount,
  top: recipes.ratingScore,
}

/** Database access for shared recipes. `publicUrl` turns an image key into its address. */
export class RecipeStore {
  private readonly db: Db
  private readonly publicUrl: (key: string) => string

  constructor(db: Db, publicUrl: (key: string) => string) {
    this.db = db
    this.publicUrl = publicUrl
  }

  private toImage(row: ImageRow): SharedImage {
    return {
      id: row.id,
      url: this.publicUrl(row.key),
      width: row.width,
      height: row.height,
      caption: row.caption,
      subjects: row.subjects as ImageSubject[],
    }
  }

  private toShared(row: RecipeRow, rowImages: ImageRow[]): SharedRecipe {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      author: row.author,
      tags: row.tags,
      camera: row.camera,
      settings: row.settings,
      images: rowImages.map((i) => this.toImage(i)),
      stats: {
        ratingAverage:
          row.ratingCount > 0 ? Math.round((row.ratingSum / row.ratingCount) * 10) / 10 : null,
        ratingCount: row.ratingCount,
        libraryCount: row.libraryCount,
      },
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }
  }

  private async imagesFor(ids: string[]): Promise<Map<string, ImageRow[]>> {
    const byRecipe = new Map<string, ImageRow[]>()
    if (ids.length === 0) return byRecipe
    const rows = await this.db
      .select()
      .from(images)
      .where(inArray(images.recipeId, ids))
      .orderBy(asc(images.position))
    for (const r of rows) byRecipe.set(r.recipeId, [...(byRecipe.get(r.recipeId) ?? []), r])
    return byRecipe
  }

  /** `ownerHash` is a function of the new id, so it is made once the id is known. */
  async publish(
    req: PublishRequest,
    manageToken: string,
    ownerHash: (recipeId: string) => string,
  ): Promise<SharedRecipe> {
    const id = newId()
    const [row] = await this.db
      .insert(recipes)
      .values({
        id,
        ownerDeviceHash: ownerHash(id),
        // The schema requires a title unless the settings are a Fujifilm recipe.
        title: req.title ?? (req.settings.system === 'fujifilm' ? req.settings.recipe.name : ''),
        description: req.description ?? null,
        author: req.author ?? null,
        tags: [...new Set(req.tags ?? [])],
        camera: req.camera ?? null,
        system: req.settings.system,
        base: baseOf(req.settings),
        settings: req.settings,
        manageTokenHash: hashToken(manageToken),
        // Set here, not by now(), so it has the millisecond precision the page cursor carries.
        createdAt: new Date(),
      })
      .returning()
    return this.toShared(row!, [])
  }

  async get(id: string): Promise<SharedRecipe | null> {
    const [row] = await this.db.select().from(recipes).where(eq(recipes.id, id))
    if (!row) return null
    return this.toShared(row, (await this.imagesFor([id])).get(id) ?? [])
  }

  /** The stored token hash, for the owner check. */
  async tokenHash(id: string): Promise<string | null> {
    const [row] = await this.db
      .select({ hash: recipes.manageTokenHash })
      .from(recipes)
      .where(eq(recipes.id, id))
    return row?.hash ?? null
  }

  /** One page in the given order (newest by default). The cursor is the last item's sort value and id. */
  async list(q: ListQuery): Promise<{ recipes: SharedRecipe[]; nextCursor: string | null }> {
    const sort = q.sort ?? 'new'
    const column = SORTS[sort]
    const where: SQL[] = []
    if (q.system) where.push(eq(recipes.system, q.system))
    if (q.base) where.push(eq(recipes.base, q.base))
    if (q.tag) where.push(arrayContains(recipes.tags, [q.tag.toLowerCase()]))
    const after = q.cursor ? decodeCursor(q.cursor, sort) : null
    if (after) {
      where.push(
        or(lt(column, after.value), and(eq(column, after.value), lt(recipes.id, after.id)))!,
      )
    }
    const rows = await this.db
      .select()
      .from(recipes)
      .where(and(...where))
      .orderBy(desc(column), desc(recipes.id))
      .limit(q.limit + 1)
    const page = rows.slice(0, q.limit)
    const byRecipe = await this.imagesFor(page.map((r) => r.id))
    const last = page.at(-1)
    return {
      recipes: page.map((r) => this.toShared(r, byRecipe.get(r.id) ?? [])),
      nextCursor: rows.length > q.limit && last ? encodeCursor(last, sort) : null,
    }
  }

  async update(id: string, req: UpdateRequest): Promise<SharedRecipe | null> {
    const set: Partial<typeof recipes.$inferInsert> = { updatedAt: new Date() }
    if (req.settings) {
      set.settings = req.settings
      set.system = req.settings.system
      set.base = baseOf(req.settings)
    }
    if (req.title !== undefined) set.title = req.title
    if (req.description !== undefined) set.description = req.description || null
    if (req.author !== undefined) set.author = req.author
    if (req.tags !== undefined) set.tags = [...new Set(req.tags)]
    if (req.camera !== undefined) set.camera = req.camera
    await this.db.update(recipes).set(set).where(eq(recipes.id, id))
    return this.get(id)
  }

  /**
   * Deletes the recipe (its images, reviews and reports go with it) and returns
   * the image keys to remove from the bucket. The keys are queued in
   * pending_deletions in the same transaction, so a failed bucket delete is
   * retried by the janitor (cleanup.ts) instead of leaving public objects behind.
   */
  async delete(id: string): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      // Locked first, so an image completing meanwhile (addImage) either
      // commits before the keys are read or finds the recipe gone.
      await lockRecipe(tx, id)
      const rows = await tx.select({ key: images.key }).from(images).where(eq(images.recipeId, id))
      const keys = rows.map((r) => r.key)
      await queueDeletions(tx, keys, new Date())
      await tx.delete(recipes).where(eq(recipes.id, id))
      return keys
    })
  }

  async imageCount(recipeId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(images)
      .where(eq(images.recipeId, recipeId))
    return row?.n ?? 0
  }

  /** An image of the recipe, if it exists. */
  async findImage(recipeId: string, imageId: string): Promise<SharedImage | null> {
    const [row] = await this.db
      .select()
      .from(images)
      .where(and(eq(images.id, imageId), eq(images.recipeId, recipeId)))
    return row ? this.toImage(row) : null
  }

  /**
   * Records an image whose public copy is already in the bucket. The recipe row
   * is locked, so concurrent completions can't both squeeze under the limit, and
   * the same transaction clears the key's pending deletion (reserveKey), which
   * is what makes the object permanent.
   *
   * The image id comes from the upload, so completing the same upload twice
   * returns the first image (`created: false`, and this attempt's copy is the
   * caller's to remove) instead of adding another.
   * Otherwise the answer is 'gone' (no recipe), 'full' (`limit` images) or
   * 'expired' (the reservation lapsed, or the janitor has claimed the key), and
   * the caller removes the object.
   */
  async addImage(
    image: Omit<ImageRow, 'createdAt' | 'position'>,
    limit: number,
    /** Until when the upload's token works; its claim is kept that long. */
    claimUntil: Date,
  ): Promise<{ image: SharedImage; created: boolean } | 'gone' | 'full' | 'expired'> {
    return this.db.transaction(async (tx) => {
      if (!(await lockRecipe(tx, image.recipeId))) return 'gone'
      const [done] = await tx.select().from(images).where(eq(images.id, image.id))
      // Another attempt already committed this upload. This attempt's copy keeps
      // its reservation: the caller deletes it, or the janitor does.
      if (done) {
        if (done.recipeId !== image.recipeId) return 'gone'
        return { image: this.toImage(done), created: false }
      }
      // Past the cutoff the claim may already be cleaned up, so nothing is admitted.
      if (claimUntil.getTime() <= Date.now()) return 'expired'
      // The upload already became an image that is gone now: used once.
      const [claimed] = await tx
        .select({ id: uploadClaims.id })
        .from(uploadClaims)
        .where(eq(uploadClaims.id, image.id))
      if (claimed) return 'expired'
      // Locks the reservation too: a sweep holding it (sweepDeletions) is
      // removing the object, and once it commits the row is gone.
      const [reserved] = await tx
        .select({ key: pendingDeletions.key })
        .from(pendingDeletions)
        .where(and(eq(pendingDeletions.key, image.key), gt(pendingDeletions.notBefore, new Date())))
        .for('update')
      if (!reserved) return 'expired'
      const [held] = await tx
        .select({ n: count() })
        .from(images)
        .where(eq(images.recipeId, image.recipeId))
      if ((held?.n ?? 0) >= limit) return 'full'
      const [row] = await tx
        .insert(images)
        .values({
          ...image,
          position: sql`(select coalesce(max(${images.position}), -1) + 1 from ${images} where ${images.recipeId} = ${image.recipeId})`,
        })
        .returning()
      await tx.delete(pendingDeletions).where(eq(pendingDeletions.key, image.key))
      await tx.insert(uploadClaims).values({ id: image.id, expiresAt: claimUntil })
      await tx.update(recipes).set({ updatedAt: new Date() }).where(eq(recipes.id, image.recipeId))
      return { image: this.toImage(row!), created: true }
    })
  }

  /** Removes one image and returns its key (queued for deletion), or null if the recipe has no such image. */
  async deleteImage(recipeId: string, imageId: string): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .delete(images)
        .where(and(eq(images.id, imageId), eq(images.recipeId, recipeId)))
        .returning({ key: images.key })
      if (row) await queueDeletions(tx, [row.key], new Date())
      return row?.key ?? null
    })
  }

  /**
   * Queues `key` for deletion `graceMs` from now, before its public object is
   * written. If the request dies before addImage commits, the janitor removes
   * the orphan once the grace period is over.
   */
  async reserveKey(key: string, graceMs: number): Promise<void> {
    await queueDeletions(this.db, [key], new Date(Date.now() + graceMs))
  }

  /** Keys whose deletion is due, oldest first. */
  async dueDeletions(limit: number): Promise<string[]> {
    const rows = await this.db
      .select({ key: pendingDeletions.key })
      .from(pendingDeletions)
      .where(lte(pendingDeletions.notBefore, new Date()))
      .orderBy(asc(pendingDeletions.notBefore))
      .limit(limit)
    return rows.map((r) => r.key)
  }

  /**
   * One janitor batch: removes up to `limit` due keys from the bucket with
   * `remove`, holding their rows locked meanwhile, so a late completion
   * (addImage) either committed before or finds its reservation gone. Keys an
   * image row still uses (a retried completion reserved them again) leave the
   * queue without touching the bucket. If `remove` throws, nothing leaves the
   * queue and the next sweep retries. Returns how many keys it handled.
   */
  async sweepDeletions(limit: number, remove: (keys: string[]) => Promise<void>): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ key: pendingDeletions.key })
        .from(pendingDeletions)
        .where(lte(pendingDeletions.notBefore, new Date()))
        .orderBy(asc(pendingDeletions.notBefore))
        .limit(limit)
        .for('update', { skipLocked: true })
      const keys = rows.map((r) => r.key)
      if (keys.length === 0) return 0
      const used = await tx
        .select({ key: images.key })
        .from(images)
        .where(inArray(images.key, keys))
      const inUse = new Set(used.map((r) => r.key))
      const orphans = keys.filter((k) => !inUse.has(k))
      if (orphans.length) await remove(orphans)
      await tx.delete(pendingDeletions).where(inArray(pendingDeletions.key, keys))
      return keys.length
    })
  }

  /** Marks keys as removed from the bucket. */
  async finishDeletions(keys: string[]): Promise<void> {
    if (keys.length)
      await this.db.delete(pendingDeletions).where(inArray(pendingDeletions.key, keys))
  }

  /** Deletes upload counts from before yesterday (`today` is YYYY-MM-DD, UTC). */
  async deleteOldQuota(today: string): Promise<void> {
    await this.db.delete(quotaUsage).where(lt(quotaUsage.day, previousDay(today)))
    // A day past their cutoff, well after addImage stops admitting completions for them.
    await this.db
      .delete(uploadClaims)
      .where(lt(uploadClaims.expiresAt, new Date(Date.now() - 24 * 60 * 60 * 1000)))
  }

  /** True when the review exists and belongs to the recipe. */
  async reviewBelongs(recipeId: string, reviewId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: reviews.id })
      .from(reviews)
      .where(and(eq(reviews.id, reviewId), eq(reviews.recipeId, recipeId)))
    return !!row
  }

  async report(recipeId: string, reason: string, reviewId?: string): Promise<void> {
    await this.db
      .insert(reports)
      .values({ id: newId(12), recipeId, reviewId: reviewId ?? null, reason })
  }

  /** True when the hash is the publishing device's for this recipe. */
  async isOwnerDevice(recipeId: string, hash: string): Promise<boolean> {
    const [row] = await this.db
      .select({ hash: recipes.ownerDeviceHash })
      .from(recipes)
      .where(eq(recipes.id, recipeId))
    return row?.hash === hash
  }

  /**
   * Counts one use of `kind` for a device today and says whether it was within
   * `limit`. One statement, so concurrent requests can't both slip under it.
   */
  async consumeQuota(
    subjectHash: string,
    day: string,
    kind: QuotaKind,
    limit: number,
  ): Promise<boolean> {
    const rows = await this.db
      .insert(quotaUsage)
      .values({ subjectHash, day, kind, count: 1 })
      .onConflictDoUpdate({
        target: [quotaUsage.subjectHash, quotaUsage.day, quotaUsage.kind],
        set: { count: sql`${quotaUsage.count} + 1` },
        setWhere: sql`${quotaUsage.count} < ${limit}`,
      })
      .returning({ count: quotaUsage.count })
    return rows.length > 0
  }

  /**
   * Runs a change to a recipe's reviews or library adds and recomputes its
   * counters in one transaction, with the recipe row locked first. Concurrent
   * changes then take turns, so a slower refresh can't overwrite a newer one,
   * and a failure rolls back the change and the counters together. Returns null
   * when the recipe doesn't exist.
   */
  private async withStats<T>(recipeId: string, change: (tx: Db) => Promise<T>): Promise<T | null> {
    return this.db.transaction(async (tx) => {
      if (!(await lockRecipe(tx, recipeId))) return null
      const result = await change(tx)
      const ratingCount = sql<number>`(select count(*) from ${reviews} where ${reviews.recipeId} = ${recipeId})::int`
      const ratingSum = sql<number>`(select coalesce(sum(${reviews.rating}), 0) from ${reviews} where ${reviews.recipeId} = ${recipeId})::int`
      await tx
        .update(recipes)
        .set({
          ratingCount,
          ratingSum,
          ratingScore: sql`round(1000.0 * (${PRIOR_MEAN * PRIOR_WEIGHT} + ${ratingSum}) / (${PRIOR_WEIGHT} + ${ratingCount}))::int`,
          libraryCount: sql`(select count(*) from ${libraryAdds} where ${libraryAdds.recipeId} = ${recipeId})::int`,
        })
        .where(eq(recipes.id, recipeId))
      return result
    })
  }

  /** Adds or replaces this device's review of the recipe; null if the recipe is gone. */
  async upsertReview(
    recipeId: string,
    reviewerHash: string,
    req: ReviewRequest,
  ): Promise<{ review: SharedReview; created: boolean } | null> {
    const now = new Date()
    return this.withStats(recipeId, async (tx) => {
      // The recipe is locked, so this device's review can't appear in between.
      const [before] = await tx
        .select({ id: reviews.id })
        .from(reviews)
        .where(and(eq(reviews.recipeId, recipeId), eq(reviews.reviewerHash, reviewerHash)))
      const [row] = await tx
        .insert(reviews)
        .values({
          id: newId(12),
          recipeId,
          reviewerHash,
          rating: req.rating,
          body: req.body || null,
          author: req.author ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [reviews.recipeId, reviews.reviewerHash],
          set: {
            rating: req.rating,
            body: req.body || null,
            author: req.author ?? null,
            updatedAt: now,
          },
        })
        .returning()
      return { review: toReview(row!), created: !before }
    })
  }

  /** Deletes this device's review (or, with `reviewId`, any review, for the admin). */
  async deleteReview(
    recipeId: string,
    by: { reviewerHash: string } | { reviewId: string },
  ): Promise<boolean> {
    const match =
      'reviewId' in by ? eq(reviews.id, by.reviewId) : eq(reviews.reviewerHash, by.reviewerHash)
    const gone = await this.withStats(recipeId, async (tx) => {
      const rows = await tx
        .delete(reviews)
        .where(and(eq(reviews.recipeId, recipeId), match))
        .returning({ id: reviews.id })
      return rows.length > 0
    })
    return gone === true
  }

  /** Newest first. The cursor is the last review's `createdAt|id`. */
  async listReviews(recipeId: string, cursor: string | undefined, limit: number) {
    const where: SQL[] = [eq(reviews.recipeId, recipeId)]
    const after = cursor ? decodeCursor(cursor, 'new') : null
    if (after) {
      where.push(
        or(
          lt(reviews.createdAt, after.value as Date),
          and(eq(reviews.createdAt, after.value as Date), lt(reviews.id, after.id)),
        )!,
      )
    }
    const rows = await this.db
      .select()
      .from(reviews)
      .where(and(...where))
      .orderBy(desc(reviews.createdAt), desc(reviews.id))
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      reviews: page.map(toReview),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url')
          : null,
    }
  }

  /**
   * Counts a library add once per device. The counters are recomputed even
   * when the add was already there, so a retry repairs them.
   */
  async addToLibrary(recipeId: string, adderHash: string): Promise<void> {
    await this.withStats(recipeId, (tx) =>
      tx.insert(libraryAdds).values({ recipeId, adderHash }).onConflictDoNothing(),
    )
  }

  async removeFromLibrary(recipeId: string, adderHash: string): Promise<void> {
    await this.withStats(recipeId, (tx) =>
      tx
        .delete(libraryAdds)
        .where(and(eq(libraryAdds.recipeId, recipeId), eq(libraryAdds.adderHash, adderHash))),
    )
  }

  async listReports(limit = 100) {
    return this.db.select().from(reports).orderBy(desc(reports.createdAt)).limit(limit)
  }
}

function encodeCursor(row: RecipeRow, sort: RecipeSort): string {
  const value =
    sort === 'new'
      ? row.createdAt.toISOString()
      : String(sort === 'popular' ? row.libraryCount : row.ratingScore)
  return Buffer.from(`${value}|${row.id}`).toString('base64url')
}

function decodeCursor(
  cursor: string,
  sort: RecipeSort,
): { value: Date | number; id: string } | null {
  const [raw, id] = Buffer.from(cursor, 'base64url').toString().split('|')
  if (!id || raw === undefined) return null
  if (sort === 'new') {
    const at = new Date(raw)
    return Number.isNaN(at.getTime()) ? null : { value: at, id }
  }
  const n = Number(raw)
  return Number.isSafeInteger(n) ? { value: n, id } : null
}

function toReview(row: ReviewRow): SharedReview {
  return {
    id: row.id,
    rating: row.rating,
    body: row.body,
    author: row.author,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** The UTC day before `day` (YYYY-MM-DD). */
function previousDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
}

/** Locks the recipe row for the rest of the transaction; false if it doesn't exist. */
async function lockRecipe(tx: Db, id: string): Promise<boolean> {
  const rows = await tx
    .select({ id: recipes.id })
    .from(recipes)
    .where(eq(recipes.id, id))
    .for('update')
  return rows.length > 0
}

/** Queues bucket keys for deletion from `notBefore` on (an earlier time wins on conflict). */
async function queueDeletions(db: Db, keys: string[], notBefore: Date): Promise<void> {
  if (keys.length === 0) return
  await db
    .insert(pendingDeletions)
    .values(keys.map((key) => ({ key, notBefore })))
    .onConflictDoUpdate({
      target: pendingDeletions.key,
      set: { notBefore: sql`least(${pendingDeletions.notBefore}, excluded.not_before)` },
    })
}
