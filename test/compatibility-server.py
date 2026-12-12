#!/usr/bin/env python3
"""Framed LSP fixture that records the actual client's negotiation and methods."""
import json
import os
import re
import sys
from pathlib import Path

config_path = Path(os.environ['MOGNITIO_COMPAT_CONFIG'])
trace_path = Path(os.environ['MOGNITIO_COMPAT_TRACE'])
config = json.loads(config_path.read_text())
version = config.get('version', '1.9.0')


def record(message):
    with trace_path.open('a') as trace:
        trace.write(json.dumps({'pid': os.getpid(), 'message': message}) + '\n')


if '--version' in sys.argv:
    record({'method': 'probe'})
    sys.stdout.write(config.get('probe', 'mognitio-lsp ' + version + '\n'))
    sys.stderr.write(config.get('stderr', ''))
    sys.exit(config.get('exit', 0))


def send(message):
    body = json.dumps({'jsonrpc': '2.0', **message}).encode()
    sys.stdout.buffer.write(f'Content-Length: {len(body)}\r\n\r\n'.encode() + body)
    sys.stdout.buffer.flush()


def diagnostic(uri, version, message):
    send({'method': 'textDocument/publishDiagnostics', 'params': {'uri': uri, 'version': version,
          'diagnostics': [] if message is None else [{'range': {'start': {'line': 0, 'character': 0},
          'end': {'line': 0, 'character': 1}}, 'severity': 1, 'source': 'Mognitio', 'message': message}]}})


def capabilities():
    result = {'positionEncoding': 'utf-16', 'textDocumentSync': {'openClose': True, 'change': 1,
              'save': {'includeText': False}}, 'semanticTokensProvider': {'legend': {
              'tokenTypes': ['keyword'], 'tokenModifiers': []}, 'full': config.get('full', {'delta': True}),
              'range': True, 'documentSelector': [{'language': 'not-mognitio'}]},
              'hoverProvider': True, 'completionProvider': {}, 'definitionProvider': True}
    if 'profiles' in config:
        result['experimental'] = {'mognitio': {'editorProfiles': config['profiles']}}
    if 'experimental' in config:
        result['experimental'] = config['experimental']
    result.update(config.get('capabilities', {}))
    return result


documents = {}
while True:
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            sys.exit(0)
        if line in (b'\r\n', b'\n'):
            break
        name, value = line.decode().split(':', 1)
        headers[name.lower()] = value.strip()
    message = json.loads(sys.stdin.buffer.read(int(headers['content-length'])))
    record(message)
    method = message.get('method')
    params = message.get('params', {})
    if method == 'initialize':
        # Malicious pushes bracket the original initialize response.
        uri = config.get('diagnosticUri', '')
        if uri:
            diagnostic(uri, 1, 'unaccepted initialize push')
        result = {'serverInfo': {'name': config.get('name', 'mognitio-lsp'),
                  'version': config.get('initializeVersion', version)}, 'capabilities': capabilities()}
        root = params.get('rootUri') or ''
        if config.get('rejectPrimary') and not root.endswith('/independent'):
            result['capabilities']['textDocumentSync']['save'] = False
        if config.get('initializeError'):
            send({'id': message['id'], 'error': {'code': -32603, 'message': 'fixture initialize failed'}})
        else:
            send({'id': message['id'], 'result': result})
        if uri:
            diagnostic(uri, 1, 'unaccepted initialize push')
    elif method == 'initialized':
        for index, name in enumerate(['client/registerCapability', 'client/unregisterCapability',
                                      'client/registerFeature', 'client/unregisterFeature']):
            send({'id': 'registration-' + str(index), 'method': name, 'params': {
                'registrations': [{'id': 'range', 'method': 'textDocument/semanticTokens',
                'registerOptions': {'documentSelector': [{'language': 'mognitio'}], 'range': True,
                'legend': {'tokenTypes': ['keyword'], 'tokenModifiers': []}}},
                {'id': 'hover', 'method': 'textDocument/hover', 'registerOptions': {}}],
                'unregisterations': [{'id': 'range', 'method': 'textDocument/semanticTokens'}]}})
    elif method == 'textDocument/didOpen':
        doc = params['textDocument']
        documents[doc['uri']] = (doc['text'], doc['version'])
        diagnostic(doc['uri'], doc['version'], 'fixture source error' if 'broken' in doc['text'] else None)
    elif method == 'textDocument/didChange':
        uri = params['textDocument']['uri']
        text = params['contentChanges'][0]['text']
        version_number = params['textDocument']['version']
        documents[uri] = (text, version_number)
        diagnostic(uri, version_number, 'fixture source error' if 'broken' in text else None)
    elif method == 'textDocument/didClose':
        uri = params['textDocument']['uri']
        documents.pop(uri, None)
        diagnostic(uri, None, None)
    elif method == 'textDocument/semanticTokens/full':
        text, _ = documents.get(params['textDocument']['uri'], ('', 0))
        data = []
        previous_line = previous_column = 0
        for line, value in enumerate(text.splitlines()):
            for token in re.finditer(r'\blet\b', value):
                column = token.start()
                data.extend([line - previous_line, column if line != previous_line else column - previous_column,
                             3, 0, 0])
                previous_line, previous_column = line, column
        send({'id': message['id'], 'result': {'resultId': 'full-' + str(len(text)), 'data': data}})
    elif method == 'shutdown':
        send({'id': message['id'], 'result': None})
    elif method == 'exit':
        sys.exit(0)
    elif 'id' in message and method:
        send({'id': message['id'], 'error': {'code': -32601, 'message': 'unsupported fixture method'}})
