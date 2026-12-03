/** A session-creation request for a compute context was refused with HTTP 403. */
export class ContextSessionDeniedError extends Error {
  constructor() {
    super('Compute context session creation was denied.')
    this.name = 'ContextSessionDeniedError'
  }
}
