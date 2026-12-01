/** Thrown when Kinde's Account API or Management API cannot answer. */
export class EntitlementsError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "EntitlementsError";
    this.status = status;
  }
}
