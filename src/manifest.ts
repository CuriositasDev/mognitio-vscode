export type ManifestDisk = {hash: string; stamp: string};

/** Receipt-time evidence and observations while a raw notification establishes its first hash. */
export class ManifestBaseline {
  private observed = false;
  private disk?: string;
  private invalid = false;
  private readonly confirmed?: string;
  constructor(private readonly receipt: string | undefined, confirmed: ManifestDisk | undefined) {
    // A pre-receipt silent change makes older confirmed bytes ineligible.
    if (receipt !== undefined && receipt === confirmed?.stamp) this.confirmed = confirmed.hash;
  }
  acceptsRead(disk: string, initial: string, stable: boolean): boolean {
    // Matching receipt metadata binds fresh bytes to this notification. Earlier
    // confirmed bytes also permit harmless timestamp churn or same-content rewrites.
    return this.receipt !== undefined && ((stable && initial === this.receipt) || disk === this.confirmed);
  }
  observe(disk: string | undefined): void {
    if (disk === undefined || (this.observed && disk !== this.disk)) this.invalid = true;
    this.observed = true;
    this.disk = disk;
  }
  accepts(disk: string): boolean {
    return !this.invalid && (!this.observed || this.disk === disk);
  }
}

/** A received manifest diagnostic set belongs to the observed disk contents. */
export class ManifestDiagnostics<T> {
  private disk?: string;
  private observed = false;
  private generation = 0;
  private identity?: string;
  get revision(): number {return this.generation;}
  get confirmedDisk(): ManifestDisk | undefined {
    return this.disk !== undefined && this.identity !== undefined ? {hash:this.disk,stamp:this.identity} : undefined;
  }
  matches(disk: string | undefined): boolean {return disk !== undefined && disk === this.disk;}
  private cached?: {disk: string, value: T};
  private waiting = true;
  observe(disk: string | undefined, identity?: string): void {
    if (disk === undefined || (this.observed && disk !== this.disk)) ++this.generation;
    this.observed = true;
    if (disk === undefined || disk !== this.disk) {
      this.cached = undefined;
      this.waiting = true;
    }
    this.disk = disk;
    this.identity = identity;
  }
  publish(disk: string | undefined, value: T, identity?: string): void {
    this.observe(disk,identity);
    if (disk !== undefined) {
      this.cached = {disk, value};
      this.waiting = false;
    }
  }
  visible(dirty: boolean): T | undefined {
    return dirty || this.waiting ? undefined : this.cached?.value;
  }
  clear(): void {this.observe(undefined);}
}
