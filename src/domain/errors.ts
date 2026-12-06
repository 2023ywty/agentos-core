export type DenialReason =
  | 'invalid_host'
  | 'untrusted_origin'
  | 'auth_required'
  | 'invalid_access_code'
  | 'project_scope'
  | 'file_scope'
  | 'session_scope'
  | 'approval_scope'
  | 'agent_scope'
  | 'harness_scope'
  | 'skill_scope'
  | 'lock_fenced'
  | 'external_effect_denied'
  | 'capability_unmeasured'
  | 'capability_unmeasurable'
  | 'capability_gate_blocked'
  | 'sandbox_unavailable'
  | 'sandbox_image_missing'
  | 'policy_guard_blocked'
  | 'policy_downgrade_blocked'
  | 'validation_leak_blocked';

export class CoreError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly denial?: DenialReason,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CoreError';
  }
}

export class BlobIntegrityError extends CoreError {
  constructor(message: string) {
    super(500, message.startsWith('blob_integrity_error') ? message : `blob_integrity_error: ${message}`, undefined, 'blob_integrity_error');
    this.name = 'BlobIntegrityError';
  }
}
