// ═══════════════════════════════════════════════════════
// SETUP — Genera las API credentials de Polymarket
// Ejecutar: node setup-keys.js
// ═══════════════════════════════════════════════════════

import { ClobClient } from '@polymarket/clob-client';
import { Wallet } from '@ethersproject/wallet';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { config } from 'dotenv';

config();

const HOST = 'https://clob.polymarket.com';
const CHAIN_ID = 137;

async function main() {
  const pk = process.env.PRIVATE_KEY;
  if (!pk) {
    console.log('');
    console.log('❌ PRIVATE_KEY no configurada en .env');
    console.log('');
    console.log('Pasos:');
    console.log('  1. Copia .env.example a .env');
    console.log('  2. Añade tu PRIVATE_KEY y FUNDER_ADDRESS');
    console.log('  3. Ejecuta: node setup-keys.js');
    console.log('');
    process.exit(1);
  }

  const funder = process.env.FUNDER_ADDRESS || '';
  const sigType = parseInt(process.env.SIGNATURE_TYPE || '1');

  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║   CRYPTOBOT — Generando API Credentials  ║');
  console.log('╚══════════════════════════════════════════╝');
  console.log('');

  try {
    const signer = new Wallet(pk);
    console.log(`Wallet: ${signer.address}`);
    console.log(`Funder: ${funder || '(no configurado)'}`);
    console.log(`Signature Type: ${sigType}`);
    console.log('');
    console.log('Derivando API keys...');

    const client = new ClobClient(HOST, CHAIN_ID, signer);
    const creds = await client.createOrDeriveApiKey();

    console.log('');
    console.log('✅ API Credentials generadas:');
    console.log(`   API Key:    ${creds.key}`);
    console.log(`   Secret:     ${creds.secret}`);
    console.log(`   Passphrase: ${creds.passphrase}`);
    console.log('');

    // Write to .env
    if (existsSync('.env')) {
      let envContent = readFileSync('.env', 'utf8');
      envContent = envContent.replace(/^CLOB_API_KEY=.*$/m, `CLOB_API_KEY=${creds.key}`);
      envContent = envContent.replace(/^CLOB_SECRET=.*$/m, `CLOB_SECRET=${creds.secret}`);
      envContent = envContent.replace(/^CLOB_PASSPHRASE=.*$/m, `CLOB_PASSPHRASE=${creds.passphrase}`);
      writeFileSync('.env', envContent);
      console.log('✅ .env actualizado con las credenciales.');
    } else {
      console.log('⚠️  No se encontró .env — copia las credenciales manualmente.');
    }

    console.log('');
    console.log('Ahora puedes iniciar el bot con: npm start');
    console.log('');

  } catch(err) {
    console.error('❌ Error:', err.message);
    console.log('');
    console.log('Verifica que:');
    console.log('  - PRIVATE_KEY es válida');
    console.log('  - Tienes conexión a internet');
    console.log('  - Tu wallet tiene USDC en Polygon');
    process.exit(1);
  }
}

main();
