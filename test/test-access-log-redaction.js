'use strict';

// Token values in request URLs are not written to the access log.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../config');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clusterodx-accesslog-'));
const logFile = path.join(dir, 'access.log');
config.accessLog.logFile = logFile; // read when the module is first loaded
const accessLog = require('../libs/accessLog');

const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJ0YXBpcy91c2VybmFtZSI6ImFsaWNlIn0.c2lnbmF0dXJlLXZhbHVl';
const { redactUrl } = accessLog;

assert.strictEqual(redactUrl(`/task/abc/info?token=${JWT}`), '/task/abc/info?token=REDACTED');
assert.strictEqual(redactUrl(`/task/abc/info?with_output=0&token=${JWT}&line=3`), '/task/abc/info?with_output=0&token=REDACTED&line=3');
assert.strictEqual(redactUrl(`/x?access_token=${JWT}`), '/x?access_token=REDACTED');
assert.strictEqual(redactUrl(`/x?TOKEN=${JWT}#frag`), '/x?TOKEN=REDACTED#frag');
assert.strictEqual(redactUrl(`/x?%74oken=${JWT}&a=1`), '/x?%74oken=REDACTED&a=1', 'encoded parameter names');
assert.strictEqual(redactUrl(`/x?a=1;TO%4BEN=${JWT}`), '/x?a=1;TO%4BEN=REDACTED');
assert.strictEqual(redactUrl(`/x?%2574oken=${JWT}`), '/x?%2574oken=REDACTED', 'double-encoded names');
assert.strictEqual(redactUrl('/x?a=b&c'), '/x?a=b&c');
assert.strictEqual(redactUrl('/task/list'), '/task/list');
assert.strictEqual(redactUrl('/info?version=1'), '/info?version=1');

(async () => {
    try {
        accessLog('127.0.0.1', `/task/abc/info?token=${JWT}`);
        accessLog('127.0.0.2', `/task/list?token=${JWT}&x=1`);
        let content = '';
        for (let i = 0; i < 100 && content.split('\n').filter(Boolean).length < 2; i++) {
            await new Promise(resolve => setTimeout(resolve, 50));
            content = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
        }
        assert.ok(content.includes('[127.0.0.1] /task/abc/info?token=REDACTED'), content);
        assert.ok(content.includes('[127.0.0.2] /task/list?token=REDACTED&x=1'), content);
        assert.ok(!content.includes(JWT) && !/[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(content), 'no JWT-shaped string in the log');
        console.log('ACCESS LOG REDACTION TEST PASSED');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    process.exit(0);
})().catch(error => {
    console.error(error);
    process.exit(1);
});
