// Seam for verified human approval of a secretary operation.
//
// A request names the server-resolved identity, the operation (a project approval
// rule id such as 'otherCards'), the target and the exact planned change with its
// version. Chat text, tool confirmation prompts and model parameters are never
// approval. Until a verifiable approval record exists, every request is reported
// as unverified and the caller must not execute anything.
//
// When a verified approval primitive is available, it replaces this function and
// returns { state: 'approved', approvalId } only for a still-valid approval by an
// authorized human of this exact plan and version. The caller then rechecks
// delegation and the target version before it executes.
export async function verifiedApproval(_db, _request) {
  return { state: 'unverified', approvalId: null };
}
