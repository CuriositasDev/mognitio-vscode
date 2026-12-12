import type { MessageTransports, RequestMessage, ResponseMessage } from 'vscode-languageclient/node';
import { compatibility, selectedCapabilities } from './policy';

/** Validate the original initialize response before the library can register or synchronize. */
export function guardedTransports(transports: MessageTransports, version: string,
                                  expectedDevelopment: string | undefined,
                                  accepted: (basis: string) => void): MessageTransports {
  const {reader, writer} = transports;
  let initializeId: number | string | undefined;
  let ready = false;
  let rejected = false;
  const registration = new Set(['client/registerCapability', 'client/unregisterCapability',
    'client/registerFeature', 'client/unregisterFeature']);
  return {
    ...transports,
    reader: {
      onError: reader.onError, onClose: reader.onClose, onPartialMessage: reader.onPartialMessage,
      dispose: () => reader.dispose(),
      listen: callback => reader.listen(message => {
        const incoming = message as any;
        if (incoming.id !== undefined && incoming.method === undefined && incoming.id === initializeId) {
          if (rejected || ready) return;
          if (Object.hasOwn(incoming, 'error')) {rejected = true; callback(message); return;}
          const decision = compatibility(incoming.result, version, expectedDevelopment);
          if (!decision.accepted) {
            rejected = true;
            callback({jsonrpc: '2.0', id: incoming.id, error: {code: -32002, message: decision.reason}} as ResponseMessage);
            return;
          }
          ready = true;
          accepted(decision.basis);
          callback({...incoming, result: {...incoming.result,
            capabilities: selectedCapabilities(incoming.result.capabilities)}} as ResponseMessage);
          return;
        }
        // Never let server-initiated registrations affect the client's existing
        // providers, even when a request combines allowed and unsupported entries.
        if (incoming.method && incoming.id !== undefined && (!ready || registration.has(incoming.method))) {
          void writer.write({jsonrpc: '2.0', id: incoming.id,
            error: {code: -32601, message: 'Server capability registration is not supported.'}} as ResponseMessage).catch(() => {});
          return;
        }
        if (ready && !rejected) callback(message);
      })
    },
    writer: {
      onError: writer.onError, onClose: writer.onClose,
      end: () => writer.end(), dispose: () => writer.dispose(),
      write: message => {
        const outgoing = message as Partial<RequestMessage>;
        if (outgoing.method === 'initialize' && outgoing.id !== undefined && outgoing.id !== null && initializeId === undefined) {
          initializeId = outgoing.id;
        } else if (!ready && outgoing.method && !['shutdown', 'exit', '$/cancelRequest'].includes(outgoing.method)) {
          return Promise.reject(new Error('Language server initialization has not been accepted.'));
        }
        return writer.write(message);
      }
    }
  };
}
