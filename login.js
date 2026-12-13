#!/usr/bin/env node
/*
 * Login a Ring per homebridge-ring-intercom-filter.
 * Chiede email, password (non compare a schermo) e codice di verifica,
 * poi salva il token in ~/.homebridge/ring-intercom/token (permessi 600).
 * Il token non viene mai mostrato. Uso: ring-intercom-login [cartella homebridge]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { RingRestClient } from 'ring-client-api/rest-client';

const hbDir = process.argv[2] || path.join(os.homedir(), '.homebridge');
const dir = path.join(hbDir, 'ring-intercom');
const file = path.join(dir, 'token');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let muto = false;
const scrivi = rl._writeToOutput.bind(rl);
rl._writeToOutput = (s) => { if (!muto) scrivi(s); };
const righe = rl[Symbol.asyncIterator]();
async function chiedi(domanda, nascosto = false) {
  process.stdout.write(domanda);
  muto = nascosto;
  const { value } = await righe.next();
  if (nascosto) { muto = false; process.stdout.write('\n'); }
  return String(value ?? '').trim();
}

let email = (process.env.RING_EMAIL || '').trim();
while (!email.includes('@')) {
  if (email) console.log('Manca la chiocciola: se non riesci a scriverla, incolla la mail con cmd+V.');
  email = await chiedi('Email dell\'account Ring: ');
}
const password = await chiedi('Password di Ring (non compare): ', true);
const client = new RingRestClient({ email, password, controlCenterDisplayName: 'Homebridge Ring Intercom Filter' });

let auth;
try {
  auth = await client.getCurrentAuth();
} catch (e) {
  if (!client.promptFor2fa) {
    console.error('Login non riuscito:', e?.message || e);
    rl.close();
    process.exit(1);
  }
  console.log(client.promptFor2fa);
  for (;;) {
    const codice = await chiedi('Codice di verifica: ');
    try { auth = await client.getAuth(codice); break; } catch { console.log('Codice non valido, riprova.'); }
  }
}

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(file + '.tmp', auth.refresh_token + '\n', { mode: 0o600 });
fs.renameSync(file + '.tmp', file);
fs.chmodSync(file, 0o600);
rl.close();
console.log(`Login riuscito: token salvato in ${file} (permessi 600).`);
process.exit(0);
