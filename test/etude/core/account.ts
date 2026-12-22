// etude v3.9.7 の src/core/account.ts のうち、transport.ts が使うエラー型だけを置いたもの。
export class AccountError extends Error {
  status: number; code: string; body: unknown;
  constructor(message: string, status = 0, code = "error", body: unknown = {}) { super(message); this.status = status; this.code = code; this.body = body; }
}
