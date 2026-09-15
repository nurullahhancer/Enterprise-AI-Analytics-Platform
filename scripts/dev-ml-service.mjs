// Yerel geliştirmede ml-service'i (FastAPI/Python) doğru ortam
// değişkenleriyle başlatır.
//
// Ölçüldü: bu servis `npm run dev` ile birlikte OTOMATİK başlamıyordu — Node
// sunucusu (server.ts) yalnızca kendi başlıyor. Bir geliştirici bunu ayrıca,
// elle (doğru venv yorumlayıcısını, doğru portu ve ML_INTERNAL_API_KEY'i
// hatırlayarak) başlatmadığı sürece `/api/ml/analyze` sessizce yerleşik
// yedek motora düşüyor ve bunu fark etmek zor oluyor (bkz.
// docs/COMMERCIAL-READINESS-REPORT.md bölüm 23.1). Bu script o adımı
// tek komuta indirir.
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mlServiceDir = join(projectRoot, 'ml-service');
const isWindows = process.platform === 'win32';
const venvPython = join(mlServiceDir, 'venv', isWindows ? 'Scripts/python.exe' : 'bin/python');

if (!existsSync(venvPython)) {
  console.error(
    `ml-service venv bulunamadı: ${venvPython}\n` +
    'Önce ml-service dizininde bir sanal ortam oluşturup requirements.txt kurun:\n' +
    '  cd ml-service && python -m venv venv && ./venv/Scripts/pip install -r requirements.txt'
  );
  process.exit(1);
}

const apiKey = (process.env.ML_INTERNAL_API_KEY || '').trim();
if (apiKey.length < 32) {
  console.error('ML_INTERNAL_API_KEY .env dosyasında en az 32 karakter olacak şekilde tanımlı değil.');
  process.exit(1);
}

let port = '8001';
try {
  port = new URL(process.env.ML_SERVICE_URL || 'http://127.0.0.1:8001').port || '8001';
} catch {
  // .env'deki değer geçersizse varsayılan 8001'de devam edilir.
}

console.log(`ml-service başlatılıyor: http://127.0.0.1:${port} (venv: ${venvPython})`);

const child = spawn(
  venvPython,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', port, '--reload'],
  {
    cwd: mlServiceDir,
    stdio: 'inherit',
    env: { ...process.env, ML_INTERNAL_API_KEY: apiKey },
  }
);

child.on('exit', (code) => process.exit(code ?? 0));
