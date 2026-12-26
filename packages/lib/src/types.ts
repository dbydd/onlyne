export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type NodeId = string;
export type DomainId = string;
export interface DomainMembership {
  domain_id: DomainId; node_id: NodeId; state: 'active' | 'left'; revision: string;
}
export interface DomainMutation extends Mutation { expected_revision?: string }
export interface DomainDiscovery {
  domain_id: DomainId; members: DomainMembership[]; unavailable: NodeId[];
}
export interface DiscoveryCandidate {
  node_id: NodeId; instance_id: string; base_url: string; last_seen: string;
}
export interface DiscoveryRecord extends DiscoveryCandidate {
  source: string; received_at: string; expires_at: string;
  verified_at?: string; membership?: DomainMembership | null; error?: Failure;
}
export interface ServiceDescription {
  protocol: 'onlyne/3'; node_id: NodeId; instance_id: string; base_url: string;
  features: string[]; authentication: string[];
  domain: DomainId | null; membership: DomainMembership | null;
}
export interface ThreadRef { owner: NodeId; id: string }
export interface MessageRef { sender: NodeId; id: string }
export interface ResourceRef { owner: NodeId; id: string }
export type ErrorCode = 'invalid_request' | 'unauthenticated' | 'forbidden' | 'not_a_member' | 'not_found' | 'id_conflict' | 'revision_conflict' | 'request_in_progress' | 'conflict' | 'thread_closed' | 'context_lost' | 'retry_window_expired' | 'cursor_expired' | 'payload_too_large' | 'unsupported_media_type' | 'unsupported_delivery' | 'ambiguous_target' | 'ambiguous_resource' | 'capacity_exceeded' | 'internal' | 'unavailable' | 'decision_unavailable';
export interface Failure { code: ErrorCode; message: string; retryable: boolean; details?: Json }
export interface Auth { actor: NodeId; sender?: NodeId; reply_authority?: NodeId }
export interface Transaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  scan<T>(prefix: string): Promise<Array<{ key: string; value: T }>>;
}
export interface Storage {
  readonly guarantee: 'durable' | 'binding-defined';
  /** Serializable, atomic commit. Rejecting the callback rolls back every write. */
  transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T>;
}
export interface Page<T> { items: T[]; next_cursor: string | null }
export interface Mutation { idempotency_key: string; retry_until: string }
export interface DeliveryPlan { response: 'none' | 'async' | 'await'; execution: 'existing' | 'new'; context?: string }
/**
 * RFC 0003 §1: the unit of work a message belongs to. `unit` is the identity a receiver
 * dedupes on, so a re-delivery of the same unit is recognised across threads, sessions and
 * restarts; `parent` names the enclosing unit; `attempt` counts retries of one unit.
 */
export interface WorkRef {
  unit: string;
  parent?: string | null;
  attempt?: number;
}
export interface Message {
  id: string;
  sender: NodeId;
  delivery_kind: string;
  msg: string;
  meta?: {
    work?: WorkRef;
    thread?: ThreadRef;
    in_reply_to?: MessageRef;
    relation?: 'reply' | 'followup';
    mentions?: string[];
    parts?: Json[];
    data?: { [key: string]: Json };
  };
}
export interface SendRequest extends Mutation { message: Message; target_endpoint: NodeId; plan: DeliveryPlan }
export interface Receipt {
  message_ref: MessageRef; receipt_id: string; guarantee: Storage['guarantee'];
  thread_ref: ThreadRef; seq: string; plan: DeliveryPlan;
  thread_created?: boolean; previous_seq?: string;
  /**
   * The message this one answers, in the identity the owner stored: the sender's
   * `{thread,seq}` spelling is resolved before delivery, so this is the pair every
   * later read agrees on. Absent when the message answers nothing.
   */
  in_reply_to?: MessageRef;
}
export interface Entry {
  thread_ref: ThreadRef; seq: string; message: Message; authenticated_author: NodeId;
  reply_authority: NodeId; at: string;
}
export interface ReadScope { peers?: NodeId[]; since_seq?: string; related_to?: MessageRef }
export interface Member { peer: NodeId; state: 'requested' | 'active' | 'revoked' | 'denied'; access: Array<'read' | 'post'>; read_scope: ReadScope; revision: string }
export interface Thread {
  thread_ref: ThreadRef; title: string; state: 'open' | 'closed'; next_seq: string;
  event_seq: string; created_at: string; closed_at: string | null;
  messages_until?: string;
}
/**
 * A thread this node was invited into and does not own. Every field here comes from a record
 * this node already holds; the owner's title, state and member table are filled in only by a
 * caller that could ask the owner, and a row that could not ask keeps the failure instead of
 * inventing them.
 */
export interface JoinedThread {
  thread_ref: ThreadRef;
  /** The highest sequence this node holds a local record for; `0` when it holds none. */
  last_seq: string;
  /** Distinct messages this node holds for the thread. */
  message_count: number;
  /** A participant never owns the member table, so this view is read-only by construction. */
  read_only: true;
  title?: string;
  state?: Thread['state'];
  members?: Member[];
  /** The owner could not be asked; the row stays listed with what the local records prove. */
  unavailable?: Failure;
}
/** One thread record with its member table: what the describe read answers, here or at the owner. */
export interface ThreadDescription { thread: Thread; members: Member[] }
export interface Attention {
  obligation_id: string; recipient: NodeId; thread_ref: ThreadRef; seq: string;
  message_ref: MessageRef; authenticated_author: NodeId; acked: boolean;
  disposition?: 'expired';
  plan?: DeliveryPlan;
  entry?: Entry;
}
export interface Grant {
  id: string; recipient: NodeId; thread_ref: ThreadRef; revision: string; acked: boolean;
  /**
   * Set on a re-issued notice: the ref the recipient learned under the previous owner. The
   * recipient stores the new known row and drops the one this names, so a renamed owner does
   * not leave a second row pointing at an endpoint that no longer exists.
   */
  previous_thread_ref?: ThreadRef;
}
export interface Event {
  id: string; type: 'message' | 'membership' | 'thread_closed' | 'resource_event' | 'operation';
  thread_ref?: ThreadRef; resource_ref?: ResourceRef; message_ref?: MessageRef; data: Json;
}
export interface PageOptions { cursor?: string; page_size?: number }
export interface MessageQuery extends PageOptions { attention?: 'inbox' | 'thread'; since_seq?: string; peer?: NodeId; related_to?: MessageRef }
export interface ReplyPermit {
  message_ref: MessageRef; grantee: NodeId; landing: ThreadRef; expires_at: string;
  remaining: number; revoked: boolean; followup: boolean;
}
/**
 * RFC 0006 §3: the resource's runtime state. `binding` is the one pointer events route
 * through; `log_readers` is a separate authorization for the append-only log, and a
 * handover never touches it (§6).
 */
export interface Resource {
  resource_ref: ResourceRef; kind: string; operations: string[];
  binding: { handler: NodeId; cursor: string };
  log_readers: NodeId[]; revision: string;
  event_seq: string; retention_ms: number; data?: Json;
}
/** RFC 0006 §5: an event belongs to the resource, never to a recipient list. */
export interface ResourceEvent {
  resource_ref: ResourceRef; event_id: string; source_id: string;
  data: Json; at: string; expires_at: string; expired: boolean;
}
/** RFC 0006 §6: the log query. `since` is exclusive, the same side of the cursor an ack names. */
export interface LogQuery extends PageOptions { since?: string }
/** What an ack answers: the handler's confirmed position, not the event it named. */
export interface AckReceipt { resource_ref: ResourceRef; cursor: string }
/** RFC 0006 §4.3: the probe an endpoint sends to the node it wants to become handler. */
export interface HandoverProbe {
  operation_id: string; resource: ResourceRef; kind: string; operations: string[];
  metadata?: Json; initiator: NodeId; cursor: string; deadline: string;
}
export type ProbeAnswer =
  | { answer: 'accept'; cursor: string }
  | { answer: 'reject'; reason: string };
export interface OperationRequest extends Mutation {
  operation_id: string; operation: string; expected_revision?: string; data?: Json;
}
export interface OperationResult {
  operation_id: string; state: 'committed' | 'pending' | 'aborted' | 'unknown';
  data?: Json; error?: Failure;
}
export interface OperationRecord {
  actor: NodeId; request: OperationRequest; digest: string; result: OperationResult;
  resource_ref: ResourceRef; accepted_at: string; authorized_revision: string;
}
export interface Outbound {
  /**
   * `unreachable` is the terminal dead letter of a bounded retry series: the peer never
   * answered inside the window, so a later pass stops re-driving it until an explicit
   * re-send starts a new series.
   */
  request: SendRequest; expected_author: NodeId; state: 'pending' | 'accepted' | 'refused' | 'unknown' | 'unreachable';
  receipt?: Receipt; error?: Failure; created_at?: string;
  /** The peer this send addresses when it differs from the endpoint that stores the entry. */
  addressee?: NodeId;
  /** The caller's own spelling of the addressee, when it differs from the resolved node id. */
  requested?: string;
  /** Failed attempts in the current retry series, and when the next one is due. */
  attempt?: number; next_attempt?: string;
}
export interface HistoryMessage {
  message_ref: MessageRef; message: Message; direction: 'in' | 'out';
  thread_ref?: ThreadRef; seq?: string; at: string | null;
  delivery: Outbound['state'] | 'received'; consumption?: 'pending' | 'consumed';
  settlement?: AttentionSettlement;
  guarantee?: Storage['guarantee']; error?: Failure;
}
export interface Conversation {
  id: MessageRef; title: string; thread_refs: ThreadRef[]; messages: HistoryMessage[];
  last_at: string | null;
}
export interface HistoryQuery extends PageOptions { thread?: ThreadRef; message?: MessageRef }
export type AttentionSettlement =
  | { via: 'handover'; resource_ref: ResourceRef; handler: NodeId; revision: string; at: string }
  | { via: 'undeliverable'; resource_ref: ResourceRef; reason: 'resource-unavailable'; at: string };
/**
 * `injected` closes the local delivery obligation after observed consumption or an explicit
 * settlement. A settlement records why delivery ended without claiming model consumption.
 */
export interface LocalAttention {
  attention: Attention; context?: string; injected: boolean; settlement?: AttentionSettlement;
  resource_check_failures?: number;
}
export interface Target { node_id: NodeId; base_url: string; headers?: Record<string, string> }
export interface Transport {
  request<T>(target: NodeId, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
}
export interface MsgInput { delivery_kind: string; msg: string; meta?: Record<string, Json> }
export interface PreparedSend { to: NodeId; message: Message; plan: DeliveryPlan }
export type ResourceReadQuery =
  | ({ op: 'list'; owners?: NodeId[] } & PageOptions)
  | { op: 'describe'; resource: ResourceRef }
  | ({ op: 'log'; resource: ResourceRef } & LogQuery)
  | { op: 'event'; resource: ResourceRef; event_id: string }
  | ({ op: 'operations'; resource: ResourceRef } & PageOptions)
  | { op: 'status'; resource: ResourceRef; operation_id: string };
export interface ResourceInventory {
  owners: Array<{ owner: NodeId; page: Page<Resource> } | { owner: NodeId; error: Failure }>;
}
export type ResourceReadResult = ResourceInventory | Resource | Page<ResourceEvent> | ResourceEvent | Page<OperationRecord> | OperationRecord;
export type Action =
  | { kind: 'domain'; op: 'create' | 'join' | 'leave' | 'list' | 'describe' | 'discover'; domain_id?: DomainId; expected_revision?: string }
  | { kind: 'send'; to: NodeId; work?: WorkRef; thread?: ThreadRef; context?: string; in_reply_to?: MessageRef; relation?: 'reply' | 'followup'; mentions?: NodeId[]; response: DeliveryPlan['response']; execution: DeliveryPlan['execution'] }
  | { kind: 'read'; scope: 'directory' | 'neighbors' | 'threads' | 'inbox' | 'messages' | 'message' | 'evidence'; thread?: ThreadRef; message?: MessageRef; seq?: string; cursor?: string; page_size?: number; attention?: 'inbox' | 'thread' }
  | { kind: 'read'; scope: 'resources'; query: ResourceReadQuery }
  | { kind: 'thread'; op: 'create' | 'close' | 'list' | 'describe' | 'member_add' | 'member_remove'; thread?: ThreadRef; to?: NodeId; title?: string }
  | { kind: 'resource'; resource: ResourceRef; operation: string; data?: Json; expected_revision?: string };
/**
 * One lifecycle transition of the local node, emitted for offline diagnosis. Every field is an
 * identifier, a state name or a count: message bodies and credentials never appear here.
 */
export type TraceEvent =
  | { event: 'inbound.received'; obligation: string; thread: ThreadRef; seq: string; sender: NodeId; relation?: 'reply' | 'followup'; valid: boolean; context?: string; injected: boolean }
  | { event: 'inbound.duplicate'; sender: NodeId; message: string }
  | { event: 'inbound.acked'; obligation: string; thread: ThreadRef; seq: string }
  | { event: 'inbound.inject'; thread: ThreadRef; seq: string; context: string; outcome: InjectOutcome; reason?: string }
  | { event: 'inbound.settled'; thread: ThreadRef; seq: string; settlement: AttentionSettlement }
  | { event: 'inbound.resource-check.failed'; thread: ThreadRef; seq: string; resource_ref: ResourceRef; code: ErrorCode; attempts: number }
  | { event: 'consumption.confirmed'; thread: ThreadRef; seq: string; context: string; via: 'fragment' | 'tool_result' }
  | { event: 'outbound.admitted'; sender: NodeId; message: string; target: string; state: string; guarantee?: string; code?: string; resolved?: NodeId }
  | { event: 'outbound.redriven'; sender: NodeId; message: string; target: string }
  | { event: 'outbound.expired'; sender: NodeId; message: string; code: string }
  | { event: 'await.settled'; thread: ThreadRef; seq: string; waiters: number }
  /**
   * A known owner this node could not reconcile, written at most once per (owner, thread, code)
   * per window. `attempts` is how many failed passes that one line accounts for, the suppressed
   * duplicates included; the local rows a failed pull never reached are still owed, not dropped.
   */
  | { event: 'reconcile.failed'; owner: NodeId; thread: string; code: ErrorCode; message: string; attempts: number }
  /**
   * A known thread whose retry series is exhausted: the owner stayed unreachable through every
   * attempt, so reconciliation stops asking until the owner answers on another path.
   */
  | { event: 'reconcile.unreachable'; owner: NodeId; thread: string; code: ErrorCode; attempts: number }
  /** A grant the owner still holds for this node was missing here and has been re-recorded. */
  | { event: 'grant.restored'; owner: NodeId; thread: ThreadRef; grant: string }
  /**
   * Asking a trusted owner for the memberships it holds for this node failed. Deduplicated per
   * (owner, code) per window, like every other repeated failure line.
   */
  | { event: 'grant.resync.failed'; owner: NodeId; code: ErrorCode; message: string; attempts: number }
  /** A delivery series exhausted its attempts; the record is a dead letter, not a pending send. */
  | { event: 'outbound.unreachable'; sender: NodeId; message: string; target: string; attempts: number; code: ErrorCode };
/** What the host did with one inbound entry, reported back with the injection result. */
export type InjectOutcome = 'delivered' | 'queued' | 'waiting' | 'skipped' | 'consumed';
export interface Runtime {
  supports(plan: DeliveryPlan, message?: Message): Promise<boolean>;
  /** Submission returns consumed:false; an observed request boundary may confirm it later. */
  inject(entry: Entry, context?: string, plan?: DeliveryPlan): Promise<{ context: string; consumed: boolean; outcome?: InjectOutcome }>;
  todo?(entry: Entry, context: string): Promise<void>;
  /**
   * RFC 0017 §5: the one notification channel. The node calls it for every committed
   * trust transition, every inbound entry, and after each maintenance pass that changed
   * the pending-work answer. A host that renders from these events never polls storage
   * on its own; a host that misses one still converges on the next maintenance pass.
   */
  notify(event: NotifyEvent): void;
  /**
   * Optional structured trace. The node calls it on every lifecycle transition; the host maps
   * it onto its own log, so a delivery can be followed from admission to consumption offline.
   */
  trace?(event: TraceEvent): void;
  /**
   * Called by the host once it observes that the model consumed an `await` tool result
   * (RFC 0008 §5). The library records that as the shared consumption for the entry's
   * `(context, ThreadRef, seq)`, so the automatic fragment does not present it again.
   */
  confirmToolResult?(entry: Entry, context: string): Promise<void>;
}
export interface ResourceDriver {
  validate(resource: Resource, operation: string, data: Json | undefined): Promise<void>;
  execute(resource: Resource, request: OperationRequest, signal?: AbortSignal): Promise<Omit<OperationResult, 'operation_id'>>;
  query?(resource: Resource, operation_id: string): Promise<Omit<OperationResult, 'operation_id'>>;
  /**
   * RFC 0006 §2: retention has just given these events a terminal disposition. A driver that
   * keeps state per event source drops what it still holds for them here; the log rows
   * themselves stay readable with `expired: true`, so this never deletes history.
   */
  retire?(events: ResourceEvent[]): Promise<void>;
}
/** RFC 0017 key material the host hands the library: the signing key and the public key it proves. */
export interface KeyMaterial {
  readonly private_key: Uint8Array;
  readonly public_key: Uint8Array;
}

/** Load-or-create the node identity key; storage is the host's choice (RFC 0017 §2). */
export type KeyHook = (() => Promise<KeyMaterial>) & { replace?(material: KeyMaterial): Promise<void> };

export interface KeyIdentity {
  node_id: NodeId;
  public_key: string;
  fingerprint: string;
}

export interface TrustSeed { node_id: NodeId; fingerprint: string }

export interface TrustStatement {
  node_id: NodeId;
  target: NodeId;
  public_key: string;
  target_fingerprint: string;
  base_url: string;
  approved: boolean;
  nonce: string;
  timestamp: number;
  signature: string;
  previous_signature?: string;
  /**
   * Set on a reply: the nonce of the request this statement answers. A sender settles its
   * delivery obligation only on a reply that echoes the nonce it sent (RFC 0017 §3.5).
   */
  reply_nonce?: string;
}

/**
 * The observable stage of one trust relation, derived only from the approval halves
 * (RFC 0017 §3). A host renders and decides from this value; it never re-derives
 * the stage from the raw halves.
 */
export type TrustPhase = 'invited' | 'requested' | 'exchanged' | 'revoked';

/** RFC 0017 §5: what changed when the node calls `runtime.notify`. */
export type NotifyEvent =
  | { event: 'work-pending'; pending: boolean }
  | { event: 'trust'; cause: 'local-request' | 'local-accept' | 'local-revoke' | 'peer-statement' | 'rotation'; phase: TrustPhase; entry: TrustEntry; previous?: TrustEntry }
  | { event: 'inbound'; thread: ThreadRef; seq: string; sender: NodeId };

/** RFC 0017 §3: one exchange, as one object. `begin` hands this to the host. */
export interface KeyExchange {
  /** The peer the host named; the statement proves this identity, never a guess from discovery. */
  readonly node_id: NodeId;
  /** The fingerprint the peer's live key lookup proved at `begin` time. */
  readonly fingerprint: string;
  readonly public_key: string;
  readonly base_url: string;
  /**
   * Commits local approval and sends the signed introduction. `fingerprint` must repeat
   * the value shown to the user: a changed key between display and commit fails here.
   */
  confirm(fingerprint: string): Promise<TrustEntry>;
}

/** One trust-table row: a peer's verified public key and the exchange state. */
export interface TrustEntry {
  readonly node_id: NodeId;
  readonly public_key: string;
  readonly fingerprint: string;
  readonly state: 'pending' | 'trusted' | 'revoked';
  readonly first_seen: string;
  readonly last_checked: string;
  readonly local_approved: boolean;
  readonly remote_approved: boolean;
  readonly base_url: string;
  readonly history?: string[];
}

/** The stage derived from the approval halves; the single source hosts read (RFC 0017 §3). */
export function trustPhase(entry: Pick<TrustEntry, 'local_approved' | 'remote_approved' | 'state'>): TrustPhase {
  if (entry.state === 'revoked') return 'revoked';
  if (entry.local_approved && entry.remote_approved) return 'exchanged';
  return entry.local_approved ? 'requested' : 'invited';
}

/**
 * What an admission policy may read. The policy runs inside the admission transaction, so it
 * MUST read through this view and MUST NOT open a storage transaction of its own: the outer
 * transaction still holds the store, and a nested one waits on it forever.
 */
export interface AdmissionContext {
  /** The peer's exchange stage, or undefined when the two nodes never exchanged keys. */
  trust(node: NodeId): Promise<TrustPhase | undefined>;
  /** Read a handler at the same commit boundary as message admission. */
  resourceHandler(ref: ResourceRef): Promise<NodeId | undefined>;
}

export interface Plugins {
  storage: Storage;
  authenticate(request: Request): Promise<Auth | null>;
  keys?: KeyHook;
  trust_seeds?: TrustSeed[];
  resolve(node: NodeId): Promise<Target>;
  decide(input: MsgInput): Promise<Action>;
  runtime?: Runtime;
  /** When true, candidate exchange allows loopback addresses (useful in local dev & testing). */
  allow_loopback?: boolean;
  /** Supplied when the host wants the library to own the maintenance loop (RFC 0017 §6). */
  maintenanceClock?: MaintenanceClock;
  resources?: ResourceDriver;
  /** The host may adopt a dynamic resource after HTTP authentication and request parsing. */
  prepareResourceOperation?(auth: Auth, ref: ResourceRef, request: OperationRequest): Promise<void>;
  transport?: Transport;
  mayAdmit?(actor: NodeId, thread: ThreadRef, context: AdmissionContext): Promise<boolean>;
  /** Owner policy permitting a first-contact thread and membership for this actor. */
  inboundThread?(actor: NodeId, context: AdmissionContext): Promise<boolean>;
  /**
   * Target-side handover policy (RFC 0006 §4.3): whether this node takes over the resource
   * a probe names. The probe's `metadata` is what it judges from; `sender` is the endpoint
   * whose signature the probe carried. A node without this hook accepts every well-formed
   * probe from an authenticated peer.
   */
  handoverProbe?(probe: HandoverProbe, sender: NodeId): Promise<ProbeAnswer>;
  directory?(): Promise<Json>;
  executionContexts?(): Promise<Json>;
  domainCandidates?(domain_id: DomainId): Promise<NodeId[]>;
  /** Resolves a thread-local mention alias to the member node it names. */
  mention?(alias: string, thread: ThreadRef): Promise<NodeId>;
  /** Observed nodes with trust state; the same rows onlyne://neighbors renders. */
  neighbors?(): Promise<unknown>;
}
export interface NodeOptions {
  node_id: NodeId; base_url: string; plugins: Plugins;
  /** Only gateways hosting an agent board opt into the private board routes. */
  board?: import('./board-types.ts').BoardOptions;
  instance_id?: string; authentication?: string[];
  request_bytes?: number; retry_max_ms?: number; wait_ms?: number;
  /**
   * The trusted tick source, required at construction (RFC 0017 §6). Every protocol
   * clock read — transcript windows, nonce expiry, retry gates — goes through `now`,
   * and every nonce through `id`. A host that cannot supply an unguessable `id` must
   * refuse to run a keyed node instead of falling back to a default.
   */
  now: () => number;
  id: () => string;
}

/**
 * RFC 0017 §6: the timer primitives the library's maintenance loop needs. Supplying
 * them opts into `client.runMaintenance`, the loop the library owns: cadence, wake
 * handling and the pending-work re-arm all live there, so a host cannot poll at a
 * rate the protocol does not sanction. `setTimer` is one-shot: it calls `run` once and
 * the loop re-arms, so a host that repeats the callback breaks the cadence contract.
 * Every clock read goes through `NodeOptions.now`; the clock carries no second time source.
 */
export interface MaintenanceClock {
  setTimer(ms: number, run: () => void): unknown;
  clearTimer(handle: unknown): void;
}
