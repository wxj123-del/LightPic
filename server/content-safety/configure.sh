#!/bin/bash
set -euo pipefail
umask 077

if [[ $(id -u) != 0 ]]; then
  printf '%s\n' 'Run this script with sudo.' >&2
  exit 1
fi

printf '%s\n' 'Use the existing imgSecCheckV2 environment values. Input is hidden.'
IFS= read -r -s -p 'LIGHTPIC_CALLBACK_TOKEN: ' callback_token
printf '\n'
IFS= read -r -s -p 'LIGHTPIC_CALLBACK_AES_KEY: ' callback_aes_key
printf '\n'
if [[ ! $callback_token =~ ^[a-zA-Z0-9]{3,32}$ || ! $callback_aes_key =~ ^[a-zA-Z0-9+/]{43}$ ]]; then
  printf '%s\n' 'Invalid format. Configuration was not changed.' >&2
  exit 1
fi

install -d -m 700 /etc/lightpic
temporary_env=$(mktemp /etc/lightpic/.content-safety.env.XXXXXX)
trap 'rm -f "$temporary_env"' EXIT
printf '%s\n' 'LIGHTPIC_APPID=wx92141185bc34c7b2' \
  "LIGHTPIC_CALLBACK_TOKEN=$callback_token" "LIGHTPIC_CALLBACK_AES_KEY=$callback_aes_key" > "$temporary_env"
chmod 600 "$temporary_env"
mv -f "$temporary_env" /etc/lightpic/content-safety.env
unset callback_token callback_aes_key

cd "$(dirname "$0")/../.."
docker compose -f server/content-safety/compose.yaml up -d --no-build --force-recreate --wait --wait-timeout 60
docker exec -i lightpic-content-safety node <<'NODE'
const crypto = require('node:crypto');
const { readConfig, CALLBACK_PATH, UPSTREAM } = require('./server/content-safety/server');
const { signature } = require('./cloudfunctions/imgSecCheck/wechat-callback');
(async () => {
  const config = readConfig();
  if (!config.configured) throw new Error('not configured');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  const echostr = 'lightpic-vm-config-check';
  const query = new URLSearchParams({ timestamp, nonce, echostr, signature: signature(config.token, timestamp, nonce) });
  const response = await fetch(`http://127.0.0.1:8080${CALLBACK_PATH}?${query}`, { signal: AbortSignal.timeout(6000) });
  if (response.status !== 200 || await response.text() !== echostr) throw new Error('upstream verification failed');
  // An authenticated non-media message checks AES without creating an audit receipt.
  const message = Buffer.from(JSON.stringify({ action: 'LightPicConfigCheck' }));
  const length = Buffer.alloc(4); length.writeUInt32BE(message.length);
  const plain = Buffer.concat([crypto.randomBytes(16), length, message, Buffer.from(config.appid)]);
  const padding = 32 - plain.length % 32;
  const key = Buffer.from(config.aesKey + '=', 'base64');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(padding, padding)])), cipher.final()]).toString('base64');
  const aesQuery = new URLSearchParams({ timestamp, nonce, encrypt_type: 'aes', msg_signature: signature(config.token, timestamp, nonce, encrypted) });
  const aesResponse = await fetch(`${UPSTREAM}?${aesQuery}`, { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ Encrypt: encrypted }), signal: AbortSignal.timeout(6000) });
  if (aesResponse.status !== 200 || await aesResponse.text() !== 'success') throw new Error('AES verification failed');
  console.log('Token and AES verified against the existing cloud function.');
})().catch(() => {
  console.error('Verification failed. Check that both values match the existing cloud function.');
  process.exitCode = 1;
});
NODE
