#!/usr/bin/env node
// stub of the gh CLI for the export: logs the call to $STUB_LOG and returns a pending review
import { appendFileSync, readFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: 'gh', args: process.argv.slice(2), input }) + '\n');
process.stdout.write(JSON.stringify({ id: 99, html_url: 'https://github.com/o/r/pull/1#pullrequestreview-99', state: 'PENDING' }));
