import * as path from 'node:path';
/** Parse production identities separately from the legacy migration allowlist. */
export function compatibleVersion(version: unknown, expectedDevelopment?: string): boolean {
  if (typeof version !== 'string') return false;
  if (expectedDevelopment !== undefined) return version === expectedDevelopment;
  return /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(version)?.[0] === version;
}
export function legacyVersion(version: string): boolean {
  return /^0\.15\.(0|[1-9][0-9]*)$/.test(version) || /^1\.[0-9]\.0$/.test(version);
}
function object(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export type Compatibility = {accepted: true, basis: string} | {accepted: false, reason: string};
export function compatibility(result: any, version: string, expectedDevelopment?: string): Compatibility {
  if (result?.serverInfo?.name !== 'mognitio-lsp' || result?.serverInfo?.version !== version ||
      !compatibleVersion(version, expectedDevelopment)) {
    return {accepted: false, reason: 'Server identity differs from the version probe. Complete the server update and restart the language server.'};
  }
  const c = result.capabilities;
  let basis: string | undefined;
  if (object(c) && Object.hasOwn(c, 'experimental')) {
    const experimental = c.experimental;
    if (!object(experimental)) return {accepted: false, reason: 'Invalid capabilities.experimental object.'};
    if (Object.hasOwn(experimental, 'mognitio')) {
      const mognitio = experimental.mognitio;
      if (!object(mognitio)) return {accepted: false, reason: 'Invalid capabilities.experimental.mognitio object.'};
      if (Object.hasOwn(mognitio, 'editorProfiles')) {
        const profiles = mognitio.editorProfiles;
        if (!Array.isArray(profiles) || profiles.length === 0 ||
            profiles.some(id => !Number.isInteger(id) || id < 1 || id > 2147483647) ||
            new Set(profiles).size !== profiles.length) {
          return {accepted: false, reason: 'Invalid Mognitio editorProfiles declaration.'};
        }
        if (!profiles.includes(1)) return {accepted: false, reason: 'Server does not declare supported editor profile 1. Select a compatible server.'};
        basis = 'editor profile 1';
      }
    }
  }
  if (!basis) {
    if (!legacyVersion(version) && !(expectedDevelopment !== undefined && legacyVersion(version.split(/[-+]/, 1)[0]))) {
      return {accepted: false, reason: 'Server has no editor profile declaration and is outside the legacy migration versions. Select a server declaring editor profile 1.'};
    }
    basis = expectedDevelopment === undefined ? 'legacy migration version' : 'exact development identity';
  }
  if (!compatibleCapabilities(c)) return {accepted: false, reason: 'Server must provide UTF-16 positions, full document synchronization, save notifications without text, and full semantic tokens with a string legend.'};
  return {accepted: true, basis};
}
export function contains(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
export function conflicts(roots: readonly string[]): Set<number> {
  const rejected = new Set<number>();
  for (let i = 0; i < roots.length; i++) for (let j = i + 1; j < roots.length; j++) {
    if (contains(roots[i], roots[j]) || contains(roots[j], roots[i])) {
      rejected.add(i); rejected.add(j);
    }
  }
  return rejected;
}
export function compatibleCapabilities(c: any): boolean {
  const sync = c?.textDocumentSync;
  const semantic = c?.semanticTokensProvider;
  const save = sync?.save;
  const full = semantic?.full;
  const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string');
  return object(c) && c.positionEncoding === 'utf-16' && object(sync) && sync.openClose === true && sync.change === 1
    && (save === true || (object(save) && (save.includeText === undefined || save.includeText === false)))
    && object(semantic) && (full === true || (object(full) && (full.delta === undefined || typeof full.delta === 'boolean')))
    && object(semantic.legend) && strings(semantic.legend.tokenTypes) && strings(semantic.legend.tokenModifiers);
}
/** Only these capabilities may reach languageclient's automatic registration. */
export function selectedCapabilities(c: any): any {
  return {
    positionEncoding: 'utf-16',
    textDocumentSync: {openClose: true, change: 1, save: {includeText: false}},
    semanticTokensProvider: {full: true, legend: {
      tokenTypes: [...c.semanticTokensProvider.legend.tokenTypes],
      tokenModifiers: [...c.semanticTokensProvider.legend.tokenModifiers]
    }}
  };
}
/** Keep negotiation on the same protected full-token path in every session. */
export function selectedClientCapabilities(c: any): any {
  const semantic = c.textDocument?.semanticTokens;
  return {
    general: {positionEncodings: ['utf-16']},
    workspace: {semanticTokens: {refreshSupport: true}},
    textDocument: {
      synchronization: {didSave: true},
      publishDiagnostics: {relatedInformation: true, versionSupport: true},
      semanticTokens: {
        requests: {full: true}, tokenTypes: semantic?.tokenTypes ?? [],
        tokenModifiers: semantic?.tokenModifiers ?? [], formats: ['relative'],
        multilineTokenSupport: false, overlappingTokenSupport: false,
        serverCancelSupport: true, augmentsSyntaxTokens: true
      }
    }
  };
}

export function unsupportedEnvironment(platform: string, arch: string, remoteName?: string): string | undefined {
  if (platform !== 'linux' || arch !== 'x64' || remoteName) {
    return 'Unsupported Mognitio environment: ' + platform + '/' + arch +
      (remoteName ? ', remote host ' + remoteName : '') + '. Requires Linux amd64 desktop without Remote-SSH or WSL.';
  }
  return undefined;
}
