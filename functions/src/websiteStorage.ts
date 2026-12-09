import { HttpsError } from 'firebase-functions/v2/https'
import type {
  DocumentReference,
  QueryDocumentSnapshot,
  Transaction,
} from 'firebase-admin/firestore'
import { db } from './runtime'
import { WEBSITE_MAX_BYTES, type WebsiteSite } from './websiteModel'

// Private parts expire with their revision. Public parts belong to an immutable snapshot.
const PART_BYTES = 256 * 1024
interface WebsiteParts {
  partsPath: string
  byteLength: number
}
type StoredWebsite = WebsiteSite | WebsiteParts

function partRefs(parts: WebsiteParts) {
  const owner = db.doc(parts.partsPath)
  return Array.from({ length: Math.ceil(parts.byteLength / PART_BYTES) }, (_, i) =>
    owner.collection('contentParts').doc(String(i)),
  )
}

export function storeWebsite(
  tx: Transaction,
  owner: DocumentReference,
  site: WebsiteSite,
): StoredWebsite {
  const bytes = Buffer.from(JSON.stringify(site))
  if (bytes.length > WEBSITE_MAX_BYTES)
    throw new HttpsError('invalid-argument', 'The website exceeds the 2 MiB storage limit.')
  if (bytes.length <= 96 * 1024) return site
  const parts = { partsPath: owner.path, byteLength: bytes.length }
  partRefs(parts).forEach((ref, i) =>
    tx.create(ref, { bytes: bytes.subarray(i * PART_BYTES, (i + 1) * PART_BYTES) }),
  )
  return parts
}

export async function readWebsite(stored: StoredWebsite, tx?: Transaction): Promise<WebsiteSite> {
  if (!('partsPath' in stored)) return stored
  const refs = partRefs(stored)
  const docs = tx ? await tx.getAll(...refs) : await db.getAll(...refs)
  const chunks = docs.map((doc) => doc.get('bytes'))
  if (!chunks.every(Buffer.isBuffer)) throw new Error('Website content is incomplete.')
  const bytes = Buffer.concat(chunks)
  if (bytes.length !== stored.byteLength) throw new Error('Website content is incomplete.')
  return JSON.parse(bytes.toString('utf8')) as WebsiteSite
}

export function deleteDraftRevision(tx: Transaction, revision: QueryDocumentSnapshot) {
  const stored: StoredWebsite = revision.get('draft')
  if ('partsPath' in stored && stored.partsPath === revision.ref.path)
    for (const ref of partRefs(stored)) tx.delete(ref)
  tx.delete(revision.ref)
}
