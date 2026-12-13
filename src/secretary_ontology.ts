import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { join, posix } from "node:path";
import {
  ConflictError,
  matchCandidates,
  type Event,
  type SearchCandidate,
  type Store,
} from "./secretary_memory.js";

const MAX_RELATED_LIMIT = 100;
const MAX_SEEDS = 50;
const PROJECTION_SCHEMA_VERSION = "3";
type ProjectionRow = {
  ordinal: number;
  content: string;
  eventType: string;
  subjectId?: string;
  evidence: string[];
  sourceKeys: Map<string, string>;
};
type SqliteModule = typeof import("node:sqlite");
type Database = import("node:sqlite").DatabaseSync;
let sqlite: SqliteModule | undefined;

export class OntologyError extends Error {}
export class ProjectionStaleError extends OntologyError {}

function database(path: string, readOnly = false): Database {
  if (!sqlite) {
    const emitWarning = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
      if (typeof warning === "string" && warning.includes("SQLite is an experimental feature")) return;
      emitWarning.call(process, warning, ...(args as []));
    }) as typeof process.emitWarning;
    sqlite = createRequire(import.meta.url)("node:sqlite") as SqliteModule;
  }
  return new sqlite.DatabaseSync(path, readOnly ? { readOnly: true } : {});
}
function enabled(): boolean {
  return process.env.SECRETARY_ONTOLOGY_ENABLED !== "0";
}

function normpath(value: string): string {
  const doubleSlash = value.startsWith("//") && !value.startsWith("///");
  const normalized = posix.normalize(value).replace(/\/$/u, "") || (value.startsWith("/") ? "/" : ".");
  return doubleSlash && normalized.startsWith("/") ? `/${normalized}` : normalized;
}
function paths(store: Store): [string, string] {
  const directory = join(store.root, ".ontology");
  try {
    if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) {
      throw new OntologyError("ontology projection path is unsafe");
    }
    mkdirSync(directory, { mode: 0o700, recursive: true });
    chmodSync(directory, 0o700);
    store.ensureOntologyPath(directory);
    const path = join(directory, "current.sqlite");
    store.ensureOntologyPath(path);
    return [directory, path];
  } catch (error) {
    if (error instanceof OntologyError) throw error;
    throw new OntologyError("ontology projection path is unavailable", { cause: error });
  }
}

function validateAuthority(authority: string): void {
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  if (hostPort !== authority && (authority.includes("[") || authority.includes("]"))) {
    throw new Error("Invalid URL");
  }
  const openBracket = hostPort.indexOf("[");
  const closeBracket = hostPort.indexOf("]");
  if (openBracket === -1 && closeBracket === -1) return;
  if (openBracket !== 0 || closeBracket === -1) throw new Error("Invalid URL");
  const hostname = hostPort.slice(1, closeBracket);
  const port = hostPort.slice(closeBracket + 1);
  if (port && !port.startsWith(":")) throw new Error("Invalid URL");
  if (/^[vV][a-fA-F0-9]+\..+$/u.test(hostname)) return;
  if (isIP(hostname) !== 6) throw new Error("Invalid URL");
}

export function sourceKey(event: Record<string, unknown>, sourceRef: string): string | undefined {
  const parsed = sourceRef.replace(/^[\u0000-\u0020]+/u, "").replace(/[\t\r\n]/gu, "");
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(parsed);
  const hasAuthority = parsed.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(parsed);
  const authorityStart = parsed.startsWith("//") ? 2 : parsed.indexOf("://") + 3;
  const authority = hasAuthority
    ? parsed.slice(authorityStart).split(/[/?#]/u, 1)[0]
    : "";
  if (hasAuthority && authority.includes("[") !== authority.includes("]")) {
    throw new Error("Invalid URL");
  }
  if (hasAuthority) validateAuthority(authority);
  if (scheme) return sourceRef;
  if (sourceRef.startsWith("/")) return normpath(sourceRef);
  const metadata = event.pilot_metadata;
  const project = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>).project
    : undefined;
  if (typeof project === "string" && project.startsWith("/")) {
    return normpath(`${project.replace(/\/$/u, "")}/${sourceRef}`);
  }
  return undefined;
}
function writeProjection(path: string, digest: string, events: Event[]): void {
  const connection = database(path);
  let transactionStarted = false;
  try {
    connection.exec(`
            PRAGMA journal_mode=DELETE;
            CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE events (
                event_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, content TEXT NOT NULL,
                event_type TEXT NOT NULL, status TEXT NOT NULL, subject_id TEXT,
                source_snapshot_digest TEXT NOT NULL
            );
            CREATE TABLE derivations (parent_id TEXT NOT NULL, child_id TEXT NOT NULL,
                PRIMARY KEY (parent_id, child_id));
            CREATE TABLE evidence (event_id TEXT NOT NULL, source_ref TEXT NOT NULL, source_key TEXT,
                PRIMARY KEY (event_id, source_ref));
            CREATE INDEX events_subject_idx ON events(subject_id);
            CREATE INDEX derivations_parent_idx ON derivations(parent_id);
            CREATE INDEX derivations_child_idx ON derivations(child_id);
            CREATE INDEX evidence_source_key_idx ON evidence(source_key);
        `);
    connection.exec("BEGIN");
    transactionStarted = true;
    const metadata = connection.prepare("INSERT INTO metadata VALUES ($key, $value)");
    metadata.run({ $key: "snapshot_digest", $value: digest });
    metadata.run({ $key: "source_count", $value: String(events.length) });
    metadata.run({ $key: "schema_version", $value: PROJECTION_SCHEMA_VERSION });
    const event = connection.prepare(
      "INSERT INTO events VALUES ($id, $ordinal, $content, $type, $status, $subject, $digest)",
    );
    const derivation = connection.prepare("INSERT INTO derivations VALUES ($parent, $child)");
    const evidence = connection.prepare("INSERT INTO evidence VALUES ($id, $ref, $key)");
    events.forEach((item, ordinal) => {
      event.run({
        $id: item.id,
        $ordinal: ordinal,
        $content: String(item.content),
        $type: String(item.event_type),
        $status: String(item.status),
        $subject: item.subject_id ?? null,
        $digest: digest,
      });
      for (const parent of item.derived_from ?? []) {
        derivation.run({ $parent: parent, $child: item.id });
      }
      for (const ref of item.source_refs ?? []) {
        evidence.run({
          $id: item.id,
          $ref: ref,
          $key: sourceKey(item, ref) ?? null,
        });
      }
    });
    connection.exec("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      try {
        connection.exec("ROLLBACK");
      } catch {
        // The original error determines the public ontology error.
      }
    }
    if (error instanceof Error && error.message === "Invalid URL") throw error;
    throw new OntologyError("could not build ontology projection", { cause: error });
  } finally {
    connection.close();
  }
}
export function refreshProjection(store: Store): Record<string, unknown> {
  if (!enabled()) throw new OntologyError("ontology module is disabled");
  const [directory, target] = paths(store);
  const snapshot = store.ontologySnapshot();
  const temporary = join(directory, `.ontology-${randomUUID()}.sqlite`);
  try {
    writeProjection(temporary, snapshot.digest, snapshot.current);
    chmodSync(temporary, 0o600);
    const descriptor = openSync(temporary, "r");
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    store.publishOntologyProjection(snapshot.digest, temporary, target, directory);
    return {
      refreshed: true,
      projection_path: target,
      source_snapshot_digest: snapshot.digest,
      source_count: snapshot.current.length,
      regenerable: true,
    };
  } catch (error) {
    if (error instanceof ConflictError) {
      throw new ProjectionStaleError("memory changed while rebuilding ontology projection");
    }
    if (error instanceof ProjectionStaleError) throw error;
    if (error instanceof Error && error.message === "Invalid URL") throw error;
    throw new OntologyError("could not publish ontology projection", { cause: error });
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
}
export function exportProjection(store: Store): Record<string, unknown> {
  const result = refreshProjection(store);
  return {
    ...result,
    connection_string: `sqlite:///${result.projection_path}`,
    setup: "Configure this SQLite file as a read-only connection.",
  };
}
function projectionRows(
  store: Store,
  digest: string,
): [
  Map<string, ProjectionRow>,
  Array<[string, string, string | null]>,
  Array<[string, string]>,
] {
  const [, path] = paths(store);
  if (!existsSync(path)) {
    throw new ProjectionStaleError("ontology projection is missing");
  }
  let connection: Database | undefined;
  try {
    connection = database(path, true);
    const metadata = new Map(
      (connection.prepare("SELECT key, value FROM metadata").all() as Array<{ key: string; value: string }>)
        .map((row) => [row.key, row.value]),
    );
    if (
      metadata.get("schema_version") !== PROJECTION_SCHEMA_VERSION
      || metadata.get("snapshot_digest") !== digest
    ) {
      throw new ProjectionStaleError("ontology projection is stale");
    }
    const events = connection.prepare(
      "SELECT event_id, ordinal, content, event_type, status, subject_id FROM events",
    ).all() as Array<{
      event_id: string;
      ordinal: number;
      content: string;
      event_type: string;
      subject_id: string | null;
    }>;
    const evidence = connection.prepare(
      "SELECT event_id, source_ref, source_key FROM evidence",
    ).all() as Array<{
      event_id: string;
      source_ref: string;
      source_key: string | null;
    }>;
    const derivations = connection.prepare(
      "SELECT parent_id, child_id FROM derivations",
    ).all() as Array<{ parent_id: string; child_id: string }>;
    const rows = new Map(events.map((row) => [
      row.event_id,
      {
        ordinal: row.ordinal,
        content: row.content,
        eventType: row.event_type,
        subjectId: row.subject_id ?? undefined,
        evidence: [],
        sourceKeys: new Map<string, string>(),
      },
    ]));
    return [
      rows,
      evidence.map((row) => [row.event_id, row.source_ref, row.source_key]),
      derivations.map((row) => [row.parent_id, row.child_id]),
    ];
  } catch (error) {
    if (error instanceof ProjectionStaleError) throw error;
    throw new ProjectionStaleError("ontology projection is unreadable", { cause: error });
  } finally {
    connection?.close();
  }
}
function fallback(
  store: Store,
  query: string,
  limit: number,
  reason: string,
): Record<string, unknown> {
  const result = store.recall(query, Math.min(limit, MAX_RELATED_LIMIT));
  const mode = result.retrieval_mode === "token_ranked_ledger"
    ? "token_ranked_ledger_fallback"
    : "exact_ledger_fallback";
  const events = result.events as Event[];
  return {
    ...result,
    retrieval_mode: mode,
    fallback: { used: true, reason },
    seed_event_ids: events.map((event) => event.id),
    related_links: [],
    completeness: {
      complete: events.length < limit,
      truncated: events.length >= limit,
      source: result.retrieval_mode,
    },
  };
}
function validateQuery(query: string, limit: number): void {
  if (!query.trim() || [...query].length > 1_000) {
    throw new OntologyError(
      "query must be a non-empty string of at most 1000 characters",
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RELATED_LIMIT) {
    throw new OntologyError("limit must be between 1 and 100");
  }
}
function localRelated(store: Store, query: string, limit: number): Record<string, unknown> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshot = store.ontologySnapshot();
    let rows: Map<string, ProjectionRow>;
    let evidenceRows: Array<[string, string, string | null]>;
    let derivations: Array<[string, string]>;
    try {
      [rows, evidenceRows, derivations] = projectionRows(store, snapshot.digest);
    } catch (error) {
      if (!(error instanceof ProjectionStaleError)) throw error;
      refreshProjection(store);
      continue;
    }
    for (const [eventId, ref, key] of evidenceRows) {
      const row = rows.get(eventId);
      if (!row) continue;
      row.evidence.push(ref);
      if (key !== null) row.sourceKeys.set(ref, key);
    }
    const candidates: SearchCandidate[] = [...rows.entries()]
      .map(([id, row]) => ({
        id,
        eventType: row.eventType,
        ordinal: row.ordinal,
        haystack: [
          id,
          row.content,
          row.eventType,
          row.subjectId ?? "",
          ...row.evidence,
        ].join(" "),
      }))
      .sort((left, right) => right.ordinal - left.ordinal);
    const [matchMode, matched] = matchCandidates(query, candidates);
    const matching = matched.map(([candidate]) => candidate.id);
    const matchedTerms = new Map(matched.map(([candidate, terms]) => [candidate.id, terms]));
    const seeds = matching.slice(0, MAX_SEEDS);
    const seedIds = new Set(seeds);
    const reasons = new Map(seeds.map((eventId) => [eventId, ["matched_query"]]));
    const links: Array<{ from_event_id: string; to_event_id: string; type: string }> = [];
    const bySubject = new Map<string, string[]>();
    const byEvidence = new Map<string, string[]>();
    for (const [eventId, row] of rows) {
      if (row.subjectId) {
        bySubject.set(row.subjectId, [...(bySubject.get(row.subjectId) ?? []), eventId]);
      }
      for (const key of row.sourceKeys.values()) {
        byEvidence.set(key, [...(byEvidence.get(key) ?? []), eventId]);
      }
    }
    for (const seed of seeds) {
      const row = rows.get(seed) as ProjectionRow;
      if (row.subjectId) {
        for (const related of bySubject.get(row.subjectId) ?? []) {
          if (related !== seed) {
            reasons.set(related, [...(reasons.get(related) ?? []), `same_subject:${row.subjectId}`]);
            links.push({ from_event_id: seed, to_event_id: related, type: "same_subject" });
          }
        }
      }
      for (const ref of row.evidence) {
        const key = row.sourceKeys.get(ref);
        if (!key) continue;
        for (const related of byEvidence.get(key) ?? []) {
          if (related !== seed) {
            reasons.set(related, [...(reasons.get(related) ?? []), `shared_evidence:${ref}`]);
            links.push({ from_event_id: seed, to_event_id: related, type: "shared_evidence" });
          }
        }
      }
    }
    for (const [parent, child] of derivations) {
      if (seedIds.has(parent) && rows.has(child)) {
        reasons.set(child, [...(reasons.get(child) ?? []), `derived_from:${parent}`]);
        links.push({ from_event_id: parent, to_event_id: child, type: "derived_from" });
      }
      if (seedIds.has(child) && rows.has(parent)) {
        reasons.set(parent, [...(reasons.get(parent) ?? []), `source_for:${child}`]);
        links.push({ from_event_id: child, to_event_id: parent, type: "source_for" });
      }
    }
    const ordered = [...reasons.keys()].sort((left, right) => {
      const seedOrder = Number(!seedIds.has(left)) - Number(!seedIds.has(right));
      return seedOrder || (rows.get(right) as ProjectionRow).ordinal - (rows.get(left) as ProjectionRow).ordinal;
    });
    try {
      const final = store.finalOntologyEvents(snapshot.digest, ordered.slice(0, limit), reasons);
      for (const event of final.events) {
        if (matchMode === "token" && seedIds.has(event.id)) {
          event.matched_terms = matchedTerms.get(event.id);
        }
      }
      const resultIds = new Set(final.events.map((event) => event.id));
      return {
        events: final.events,
        seed_event_ids: seeds,
        related_links: links
          .filter((link) => resultIds.has(link.from_event_id) && resultIds.has(link.to_event_id))
          .slice(0, MAX_RELATED_LIMIT * 4),
        untrusted_data: true,
        retrieval_mode: matchMode === "token" ? "ontology_local_token_ranked" : "ontology_local",
        fallback: { used: false },
        source_snapshot_digest: final.digest,
        completeness: {
          complete: matching.length <= MAX_SEEDS && ordered.length <= limit,
          truncated: matching.length > MAX_SEEDS || ordered.length > limit,
          seed_total: matching.length,
          related_total: ordered.length,
        },
      };
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      if (attempt === 2) {
        throw new ProjectionStaleError("memory changed during related retrieval");
      }
      refreshProjection(store);
    }
  }
  throw new ProjectionStaleError("memory changed during related retrieval");
}
export function recallRelated(store: Store, query: string, limit = 20): Record<string, unknown> {
  validateQuery(query, limit);
  if (!enabled()) return fallback(store, query, limit, "ontology_disabled");
  try {
    return localRelated(store, query, limit);
  } catch (error) {
    if (error instanceof OntologyError) {
      return fallback(store, query, limit, "ontology_unavailable_or_stale");
    }
    throw error;
  }
}
