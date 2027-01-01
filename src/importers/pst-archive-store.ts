import {
  parsePstProvenance,
  pstIngestId,
  type PstProvenance,
  pstRawMatches,
  pstRawMetadata,
} from "../catalog/pst-provenance.ts";
import {
  type ArchiveEnvironment,
  ImportError,
  type OriginalFormat,
  type RawStream,
  splitRawKey,
  type StoreContext,
  storeOriginal,
} from "./archive-original.ts";

const PST_ORIGINAL: OriginalFormat<PstProvenance> = {
  code: "pst",
  receiptTooLarge: "pst_receipt_too_large",
  parse: parsePstProvenance,
  receivedAt: (p) => p.deliveredAt,
  metadata: pstRawMetadata,
  rawMatches: pstRawMatches,
  sameMessage: (stored, proposed) =>
    stored.accountNamespace === proposed.accountNamespace &&
    stored.pstNodeId === proposed.pstNodeId &&
    stored.deliveredAt === proposed.deliveredAt,
  observation: (pst) => ({ pst }),
};

/**
 * Stores one PST original (see `storeOriginal`). Returns the committed provenance:
 * `proposed`, or the receipt an earlier run already wrote for this item.
 */
export async function storePstSource(
  env: ArchiveEnvironment,
  proposed: PstProvenance,
  bytes: Uint8Array | RawStream,
  known: StoreContext = {},
): Promise<PstProvenance> {
  if (!parsePstProvenance(proposed)) throw new ImportError("pst_invalid_provenance");
  const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes.size;
  if (size !== proposed.rawSize) throw new ImportError("pst_invalid_provenance");
  const { accountNamespace, pstNodeId, rawKey } = proposed;
  if (splitRawKey(rawKey).ingestId !== (await pstIngestId(accountNamespace, pstNodeId)))
    throw new ImportError("pst_identity_conflict");
  if (!known.absent) {
    const previousKey = await env.MAIL_CATALOG.prepare(
      "SELECT raw_key FROM pst_messages WHERE account_namespace=? AND pst_node_id=?",
    )
      .bind(accountNamespace, pstNodeId)
      .first<string>("raw_key");
    if (previousKey !== null && previousKey !== rawKey)
      throw new ImportError("pst_identity_conflict");
  }
  return storeOriginal(env, PST_ORIGINAL, proposed, bytes, known.checkpoint);
}
