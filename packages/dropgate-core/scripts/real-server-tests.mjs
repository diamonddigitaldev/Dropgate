// The test files that run against the real Dropgate Server, started by the
// server suite's own harness (server/test/helpers/harness.mjs). They run only
// in the repository: core's source archive, unpacked on its own, has no server
// beside it, so vitest.config.ts leaves them out there. tests/copies.test.ts
// checks that every test file importing the harness is listed here.
export const REAL_SERVER_TESTS = [
  'tests/accounts-server.test.ts',
  'tests/crypto-worker.test.ts',
  'tests/direct-handles.test.ts',
  'tests/direct-node-datachannel.test.ts',
  'tests/direct.test.ts',
  'tests/hosted.test.ts',
  'tests/killed.test.ts',
  'tests/recovery-ends.test.ts',
  'tests/rendezvous.test.ts',
  'tests/tier1.test.ts',
  'tests/tier2.test.ts',
  'tests/transfer-room.test.ts',
];
