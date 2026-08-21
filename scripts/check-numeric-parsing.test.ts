/**
 * Koruma kuralının kendisi test edilir.
 *
 * Bir kural, ihlali gerçekten yakaladığı kanıtlanmadan güven vermez: sessizce
 * hiçbir şey yapmayan bir kontrol, olmayan bir kontrolden daha kötüdür çünkü
 * yanlış bir güven duygusu yaratır.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const KOK = path.resolve(__dirname, '..');
const BETIK = path.join(KOK, 'scripts', 'check-numeric-parsing.mjs');

let gecici = '';

function sahteProje(dosyalar: Record<string, string>): string {
  gecici = mkdtempSync(path.join(tmpdir(), 'kural-'));
  mkdirSync(path.join(gecici, 'scripts'), { recursive: true });
  cpSync(BETIK, path.join(gecici, 'scripts', 'check-numeric-parsing.mjs'));
  for (const [goreli, icerik] of Object.entries(dosyalar)) {
    const tamYol = path.join(gecici, goreli);
    mkdirSync(path.dirname(tamYol), { recursive: true });
    writeFileSync(tamYol, icerik);
  }
  return gecici;
}

function calistir(dizin: string): { kod: number; cikti: string } {
  try {
    const cikti = execFileSync('node', [path.join(dizin, 'scripts', 'check-numeric-parsing.mjs')], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { kod: 0, cikti };
  } catch (hata) {
    const e = hata as { status: number; stdout: string; stderr: string };
    return { kod: e.status, cikti: `${e.stdout}${e.stderr}` };
  }
}

afterEach(() => {
  if (gecici) rmSync(gecici, { recursive: true, force: true });
  gecici = '';
});

describe('Sayı/tarih çözümleme koruması', () => {
  it('kolon düzeyinde karar veren kodu kabul eder', () => {
    const dizin = sahteProje({
      'src/server/ml/parser.ts': 'export function toNumber(v: string) { return Number(v); }\n',
      'src/server/motor.ts': "import { columnToNumbers } from './ml/parser';\nexport const t = (v: string[]) => columnToNumbers(v);\n"
    });
    expect(calistir(dizin).kod).toBe(0);
  });

  it('yasak fonksiyonun içe aktarılmasını yakalar', () => {
    const dizin = sahteProje({
      'src/server/ml/parser.ts': 'export function toNumber(v: string) { return Number(v); }\n',
      'src/server/motor.ts': "import { toNumber } from './ml/parser';\nexport const t = (v: string) => toNumber(v);\n"
    });
    const sonuc = calistir(dizin);
    expect(sonuc.kod).toBe(1);
    expect(sonuc.cikti).toMatch(/toNumber/);
    expect(sonuc.cikti).toMatch(/columnToNumbers/);
  });

  it('çok satırlı içe aktarımı da yakalar', () => {
    const dizin = sahteProje({
      'src/server/ml/parser.ts': 'export function parseFlexibleDate() {}\n',
      'src/server/motor.ts': "import {\n  normalizeLabel,\n  parseFlexibleDate\n} from './ml/parser';\n"
    });
    expect(calistir(dizin).kod).toBe(1);
  });

  it('yerel kopya tanımını yakalar', () => {
    // Veri profili modülü tam olarak bunu yapmıştı: kendi `toNumber`
    // kopyasını taşıyor ve bütün noktaları binlik ayracı sayıyordu.
    const dizin = sahteProje({
      'src/server/ml/parser.ts': 'export function toNumber(v: string) { return Number(v); }\n',
      'src/server/profil.ts': 'function toNumber(v: string) { return Number(v.replace(/\\./g, "")); }\nexport const t = toNumber;\n'
    });
    const sonuc = calistir(dizin);
    expect(sonuc.kod).toBe(1);
    expect(sonuc.cikti).toMatch(/yerel bir kopya/);
  });

  it('parser modülünün kendisini muaf tutar', () => {
    const dizin = sahteProje({
      'src/server/ml/parser.ts': 'export function toNumber(v: string) { return Number(v); }\nconst x = toNumber("1");\n'
    });
    expect(calistir(dizin).kod).toBe(0);
  });

  it('test dosyalarını muaf tutar', () => {
    const dizin = sahteProje({
      'src/server/ml/parser.ts': 'export function toNumber(v: string) { return Number(v); }\n',
      'src/server/motor.test.ts': "import { toNumber } from './ml/parser';\ntoNumber('1');\n"
    });
    expect(calistir(dizin).kod).toBe(0);
  });

  it('yorum içinde geçen adı ihlal saymaz', () => {
    const dizin = sahteProje({
      'src/server/ml/parser.ts': 'export function toNumber(v: string) { return Number(v); }\n',
      'src/server/motor.ts': '// Eskiden burada toNumber kullanılıyordu; artık kolon kararı var.\nexport const t = 1;\n'
    });
    expect(calistir(dizin).kod).toBe(0);
  });
});
