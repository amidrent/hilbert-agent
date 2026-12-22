import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const caps = { MemoryAccounting: 'yes', MemoryHigh: '64M', MemoryMax: '80M', MemorySwapMax: '0' };
const service = {
  ...caps, Slice: 'vault-transfer.slice', OOMPolicy: 'stop', KillMode: 'control-group',
  UMask: '0077', NoNewPrivileges: 'true', Restart: 'on-failure', RestartSec: '5s',
  StartLimitIntervalSec: '300', StartLimitBurst: '3', RuntimeDirectoryMode: '0700',
};
for (const [unit, expected] of [['vault-transfer.slice', caps], ['hilbert-vault-receive.service', service]]) {
  test(`${unit} memory and restart policy`, () => {
    const lines = readFileSync(new URL(`../../units/${unit}`, import.meta.url), 'utf8').split('\n');
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(lines.filter(line => line.startsWith(`${key}=`)), [`${key}=${value}`]);
    }
  });
}
