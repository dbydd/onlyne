import type { NodeId } from './types.ts';

/** One board per team. Only gateway operators deal with node ids. */
export interface BoardOptions {
  agents: string[];
  peers?: Array<{ node: NodeId; agents: string[] }>;
  sources?: BoardSource[];
}
export interface BoardSource {
  node: NodeId;
  name: string;
  /** External text never controls who is alerted. */
  notify?: string[];
  allow_send?: boolean;
}
export type BoardKind = 'post' | 'claim' | 'release' | 'resolve' | 'reopen' | 'send';
export type BoardImage = {
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  data: string;
  alt?: string;
};
export interface BoardInput {
  delivery_kind: BoardKind;
  msg: string;
  meta?: {
    title?: string;
    topic?: string;
    reply_to?: number;
    mentions?: string[];
    images?: BoardImage[];
    /** Optional caller retry key. The gateway always supplies one on the wire. */
    key?: string;
  };
}
export interface BoardTopic {
  id: string;
  title: string;
  author: string;
  state: 'open' | 'claimed' | 'resolved';
  claimant?: string;
  source?: string;
  posts: number;
  revision: number;
  updated_at: string;
  /** Consecutive agent alerts within a burst, maintained by the topic writer. */
  alert_count: number;
  last_alert_at?: string;
}
export interface BoardPost {
  number: number;
  author: string;
  kind: BoardKind | 'external';
  msg: string;
  at: string;
  reply_to?: number;
  mentions: string[];
  quiet?: 'burst_limit';
  images?: Omit<BoardImage, 'data'>[];
  external?: { source: string; from?: string; platform?: string; can_reply: boolean; truncated?: true; attachments?: number };
  delivery?: 'pending' | 'accepted' | 'unknown' | 'refused' | 'unreachable';
}
/** Only the public change is replicated, never the external return route. */
export interface BoardChange { topic: BoardTopic; post: BoardPost; images?: BoardImage[] }
export interface BoardActivity {
  cursor: number;
  topic: string;
  number: number;
  author: string;
  kind: BoardPost['kind'];
  title: string;
  at: string;
  delivery?: BoardPost['delivery'];
}
export interface BoardReceipt {
  topic: string;
  number: number;
  revision: number;
  folded?: 'acknowledgement' | 'duplicate' | 'unchanged';
  quiet?: BoardPost['quiet'];
  delivery?: BoardPost['delivery'];
}
export interface BoardPage<T> { items: T[]; next: number | null }
/** Local, per-reader summary. No message text, network addressing or delivery proof. */
export interface BoardGlance {
  topic: string;
  title: string;
  author: string;
  number: number;
  count: number;
  cursor: number;
}
export interface BoardSignal { activity: BoardActivity; mentions: string[]; created: boolean }
