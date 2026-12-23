import { scan, type Kind } from "./strings.ts"

/**
 * Follows strings through one context as if every long result had been trimmed: what the agent can see, what the trim
 * would have hidden, and which hidden string the agent goes on to use. A string counts for the first result that hid
 * it, and stops counting as soon as the agent can see it anywhere else.
 */
export class Trace<Owner> {
  #visible = new Set<number>()
  #hidden = new Map<number, Owner>()

  /** Text the agent is given in full. */
  show(text: string) {
    scan(text, (h) => this.#see(h))
  }

  /** Text the trim leaves out of `owner`'s result. */
  hide(text: string, owner: Owner) {
    scan(text, (h) => {
      if (!this.#visible.has(h) && !this.#hidden.has(h)) this.#hidden.set(h, owner)
    })
  }

  /** Text the agent wrote: each hidden string in it is reported once, and is no longer hidden. */
  use(text: string, found: (owner: Owner, kind: Kind) => void) {
    scan(text, (h, kind) => {
      const owner = this.#hidden.get(h)
      if (owner !== undefined) found(owner, kind)
      this.#see(h)
    })
  }

  /** The conversation was summarised away. */
  forget() {
    this.#visible.clear()
    this.#hidden.clear()
  }

  #see(h: number) {
    this.#visible.add(h)
    this.#hidden.delete(h)
  }
}
