export type Tone = "muted" | "indigo" | "teal" | "amber" | "seal" | "danger";

export interface FieldValidationDef {
  maxLength?: number;
  pattern?: string;
  min?: number | null;
  max?: number | null;
}

export interface FieldDefinition {
  label: string;
  description: string;
  enabled: boolean;
  hidden: boolean;
  order: number;
  defaultRequired: boolean;
  defaultReadonly: boolean;
  defaultWidth: number;
  defaultHeight: number;
  options: string[];
  validation: FieldValidationDef;
  dateFormat?: string;
  signatureStyle?: string;
}

export interface DisplayRule {
  id: string;
  target: "authMethods" | "recipientRoles" | "nav" | "section";
  when: { feature?: string; param?: string; status?: string; equals?: unknown };
  effect: { hide: string[] };
}

export interface AppConfig {
  features: Record<string, boolean>;
  params: Record<string, any>;
  permissions?: { admin: string[]; sender: string[]; auditor: string[] };
  copy: Record<string, string>;
  fieldDefinitions: Record<string, FieldDefinition>;
  displayRules: DisplayRule[];
  dataMappings: {
    envelopeStatus: Record<string, { label: string; description: string; tone: Tone }>;
    recipientStatus: Record<string, { label: string; description: string; tone: Tone }>;
    roles: Record<string, string>;
    authMethods: Record<string, string>;
    events: Record<string, string>;
    [key: string]: any;
  };
  meta?: {
    version?: number;
    updatedAt?: string | null;
    runtime?: { demoMode?: boolean; demoEnv?: boolean; appEnv?: string; smsVerification?: boolean };
  };
}

export interface Me {
  user: { id: string; name: string; email: string; timezone: string };
  workspace: { id: string; name: string };
  role: "owner" | "admin" | "sender" | "auditor";
  csrfToken: string;
  permissions: Record<string, boolean>;
}

export interface Recipient {
  id: string;
  role: "signer" | "approver" | "reviewer" | "cc" | "certified_delivery";
  name: string;
  email: string;
  routing_order: number;
  status: string;
  auth_method: string;
  has_access_code?: boolean;
  last_notified_at?: string | null;
  viewed_at?: string | null;
  completed_at?: string | null;
  declined_at?: string | null;
  decline_reason?: string | null;
  approval_decision?: string | null;
  approval_comment?: string | null;
}

export interface DocItem {
  id: string;
  display_name: string;
  order_index: number;
  page_count: number;
  page_sizes: number[][];
  size_bytes: number;
  sha256: string;
  conversion_status?: "ready" | "converting" | "failed";
  conversion_error?: string | null;
  source_filename?: string | null;
  source_mime?: string | null;
  source_sha256?: string | null;
}

export interface FieldItem {
  id: string;
  document_id: string;
  recipient_id: string;
  type: string;
  page_number: number;
  x: number;
  y: number;
  width: number;
  height: number;
  required: boolean;
  readonly: boolean;
  label: string;
  placeholder: string;
  default_value: string | null;
  validation: FieldValidationDef & Record<string, any>;
  options: string[];
  group_key?: string | null;
  tab_order?: number;
  date_format?: string;
  signature_style?: string;
  date_preview?: string;
  signature?: any;
}

export interface AttachmentItem {
  id: string;
  field_id: string;
  recipient_id: string;
  original_name: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  scan_status?: "pending" | "scanning" | "clean" | "infected" | "error";
  scan_detail?: string | null;
  scanned_at?: string | null;
  uploaded_at?: string;
  download_url: string;
}

export interface ReadingAttachment {
  id: string;
  envelope_id?: string;
  original_name: string;
  filename?: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  scan_status?: string;
  uploaded_at?: string;
  view_url?: string;
  download_url?: string;
}

export interface Artifact {
  kind: string;
  filename: string;
  size_bytes: number;
  sha256: string;
  created_at?: string;
  download_url?: string;
}

export interface EventItem {
  seq: number;
  type: string;
  actor_type: string;
  actor_id?: string | null;
  payload: Record<string, any>;
  occurred_at: string;
  hash: string;
  prev_hash: string;
}

export interface EnvelopeDetail {
  id: string;
  title: string;
  email_subject: string;
  email_message: string;
  status: string;
  display_status: string;
  resume_status?: string | null;
  routing_mode: string;
  expire_days: number;
  reminder_enabled: boolean;
  first_reminder_days: number;
  reminder_interval_days: number;
  max_reminders: number;
  reminder_count: number;
  expires_at?: string | null;
  sent_at?: string | null;
  delivered_at?: string | null;
  completed_at?: string | null;
  voided_at?: string | null;
  void_reason_code?: string | null;
  void_reason?: string | null;
  decline_reason?: string | null;
  declined_by_recipient_id?: string | null;
  snapshot_hash?: string | null;
  evidence_head_hash?: string | null;
  evidence_finalized_at?: string | null;
  legal_hold?: boolean;
  legal_hold_reason?: string | null;
  legal_hold_set_at?: string | null;
  legal_hold_set_by?: string | null;
  verification_code?: string | null;
  sender?: { id: string; name: string; email: string } | null;
  handover?: { user_id: string; name: string; email: string; set_by?: string | null; set_at?: string | null } | null;
  current_order?: number | null;
  documents: DocItem[];
  recipients: Recipient[];
  fields: FieldItem[];
  artifacts: Artifact[];
  attachments?: AttachmentItem[];
  reading_attachments?: ReadingAttachment[];
  events?: EventItem[];
  created_at: string;
  updated_at: string;
  version: number;
  access_codes?: { recipient_id: string; name: string; email: string; code: string }[];
  resent_to?: string[];
  skipped_too_soon?: string[];
}

export interface EnvelopeBrief {
  id: string;
  title: string;
  status: string;
  display_status: string;
  routing_mode: string;
  current_order?: number | null;
  sender?: { id: string; name: string; email: string } | null;
  recipient_count: number;
  document_count: number;
  completed_count: number;
  recipients_preview: { id: string; name: string; email: string; role: string; status: string; routing_order: number }[];
  created_at: string;
  updated_at: string;
  sent_at?: string | null;
  completed_at?: string | null;
  expires_at?: string | null;
}


export interface AccessRequestItem {
  id: string;
  envelope_id: string;
  envelope_title?: string;
  requester_user_id: string;
  requester_name: string;
  requester_email: string;
  reason: string;
  status: "pending" | "approved" | "rejected" | "cancelled" | "expired";
  approver_user_id: string;
  approver_name: string;
  approver_email: string;
  approver_role: "sender" | "successor" | string;
  expires_at?: string | null;
  created_at?: string | null;
  decided_at?: string | null;
  decided_by?: string | null;
  decision_note?: string | null;
  granted_until?: string | null;
  can_decide?: boolean;
  is_mine?: boolean;
  is_approver?: boolean;
  envelope_status?: string;
}

export interface ParticipatingEnvelope {
  id: string;
  title: string;
  status: string;
  display_status: string;
  updated_at?: string | null;
  completed_at?: string | null;
  sender?: { id: string; name: string; email: string } | null;
  participant_roles: string[];
  pending_request?: AccessRequestItem | null;
  latest_request?: AccessRequestItem | null;
}

export interface EnvelopeAccessState {
  can_view: boolean;
  access_mode: string;
  is_participant: boolean;
  participant_roles: string[];
  envelope: {
    id: string;
    title: string;
    status: string;
    display_status: string;
    updated_at?: string | null;
    sender?: { id: string; name: string; email: string } | null;
  };
  pending_request?: AccessRequestItem | null;
  latest_request?: AccessRequestItem | null;
  approver_available: boolean;
  approver_role: string;
  envelopeAccessControl: boolean;
}
