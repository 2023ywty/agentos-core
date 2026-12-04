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
  | 'capability_gate_blocked';

export class CoreError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly denial?: DenialReason,
  ) {
    super(message);
    this.name = 'CoreError';
  }
}
