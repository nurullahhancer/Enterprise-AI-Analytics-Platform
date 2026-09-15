/**
 * EPIAS Seffaflik Platformu — saatlik gercek zamanlai tuketim indirici.
 *
 * NEDEN: Tahmin tezgahinin 2. acik ucu kayan dini bayramlar (Ramazan, Kurban;
 * her yil ~11 gun kayar). Olculdu: bayram penceresinde MASE 1.035, kontrolde
 * 0.580 — yani motor bayramda naive'den KOTU. Bunu duzeltmek icin once gercek
 * Turk takvim etkisi tasiyan bir seri gerekiyor. Elektrik tuketimi satis
 * degildir ve satis isabeti iddiasini VERMEZ; ama bayram etkisi bu veride cok
 * belirgindir ve kamuya aciktir.
 *
 * PAROLA GUVENLIGI: kimlik bilgileri YALNIZCA ortam degiskeninden okunur.
 * Komut satiri argumani olarak verilmez — argumanlar kabuk gecmisine ve islem
 * listesine dusler.
 *
 *   EPIAS_USERNAME="eposta@firma.com" EPIAS_PASSWORD="parola" \
 *     npx tsx scripts/fetch-epias-consumption.ts 2022-01-01 2026-09-01
 *
 * DOGRULANMIS: TGT ucu `POST https://giris.epias.com.tr/cas/v1/tickets`
 * (form-encoded username+password, 8 saat gecerli). Veri ucu
 * `POST .../electricity-service/v1/consumption/data/realtime-consumption`
 * kimliksiz cagrildiginda 401 donuyor — yani yol dogru, yalnizca ticket eksik.
 *
 * DOGRULANMAMIS: ticket'in hangi baslikla gonderildigi ve yanit zarfinin tam
 * sekli. Bu yuzden betik once KUCUK bir pencere dener, yaniti tanimaya calisir
 * ve tanimazsa ham JSON'u diske yazip yapisini bildirir — tahmin etmez.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const TGT_URL = 'https://giris.epias.com.tr/cas/v1/tickets';
const DATA_URL = 'https://seffaflik.epias.com.tr/electricity-service/v1/consumption/data/realtime-consumption';
const OUT_DIR = path.resolve('data', 'tr-elektrik');
/** Sunucu tarafi azami aralik dogrulanmadi; bolmek her iki durumda da dogru. */
const WINDOW_DAYS = 30;

function isoOffset(date: Date): string {
  // EPIAS ornekleri +03:00 ofsetli ISO bekliyor.
  return `${date.toISOString().slice(0, 19)}+03:00`;
}

async function getTicket(username: string, password: string): Promise<string> {
  const response = await fetch(TGT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/plain' },
    body: new URLSearchParams({ username, password }).toString()
  });
  const text = (await response.text()).trim();
  if (!response.ok || !text) {
    throw new Error(`TGT alinamadi (HTTP ${response.status}). Kullanici adi/parola veya IP kaydi kontrol edilmeli.`);
  }
  return text;
}

/** Ticket'in hangi baslikla kabul edildigi dokumante degil; sirayla denenir. */
async function fetchWindow(ticket: string, start: Date, end: Date): Promise<{ payload: unknown; header: string }> {
  const body = JSON.stringify({ startDate: isoOffset(start), endDate: isoOffset(end) });
  let lastStatus = 0;
  for (const header of ['TGT', 'tgt', 'Authorization']) {
    const value = header === 'Authorization' ? `Bearer ${ticket}` : ticket;
    const response = await fetch(DATA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', [header]: value },
      body
    });
    if (response.ok) return { payload: await response.json(), header };
    lastStatus = response.status;
  }
  throw new Error(`Veri servisi ticket'i kabul etmedi (son HTTP ${lastStatus}). Web Servis IP kaydi gerekiyor olabilir.`);
}

/** Yanit zarfi dogrulanmadi; bilinen adlar denenir, tanimazsa ham JSON yazilir. */
function extractRows(payload: unknown): Array<Record<string, unknown>> | null {
  const visit = (node: unknown, depth: number): Array<Record<string, unknown>> | null => {
    if (depth > 4 || node === null || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      return node.length > 0 && typeof node[0] === 'object' ? node as Array<Record<string, unknown>> : null;
    }
    for (const value of Object.values(node as Record<string, unknown>)) {
      const found = visit(value, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(payload, 0);
}

function toCsv(rows: Array<Record<string, unknown>>): string {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(','), ...rows.map((row) => columns.map((column) => cell(row[column])).join(','))].join('\n');
}

async function main(): Promise<void> {
  const username = process.env.EPIAS_USERNAME;
  const password = process.env.EPIAS_PASSWORD;
  if (!username || !password) {
    console.error('EPIAS_USERNAME ve EPIAS_PASSWORD ortam degiskenleri gerekli.');
    console.error('Parolayi komut satirina YAZMAYIN; arguman kabuk gecmisine duser.');
    process.exit(2);
  }

  const [startText, endText] = process.argv.slice(2);
  const start = new Date(`${startText || '2022-01-01'}T00:00:00Z`);
  const end = new Date(`${endText || new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    console.error('Tarih araligi gecersiz. Ornek: 2022-01-01 2026-09-01');
    process.exit(2);
  }

  console.log('TGT aliniyor...');
  const ticket = await getTicket(username, password);
  console.log('TGT alindi (8 saat gecerli).');

  const rows: Array<Record<string, unknown>> = [];
  let usedHeader = '';
  let pencere = 0;
  for (let cursor = new Date(start); cursor < end; cursor = new Date(cursor.getTime() + WINDOW_DAYS * 86_400_000)) {
    // Bitis gunu SERVISTE DAHIL: pencereyi bir sonrakinin basladigi gunde
    // bitirmek o gunu iki kez getiriyordu. Olculdu: 57 sinir gununde 24 yerine
    // 48 satir vardi ve o gunler gunluk seride IKI KATI gorunuyordu.
    const windowEnd = new Date(Math.min(cursor.getTime() + (WINDOW_DAYS - 1) * 86_400_000, end.getTime()));
    const { payload, header } = await fetchWindow(ticket, cursor, windowEnd);
    usedHeader = header;
    const found = extractRows(payload);
    if (!found) {
      await fs.mkdir(OUT_DIR, { recursive: true });
      const dump = path.join(OUT_DIR, 'ham-yanit.json');
      await fs.writeFile(dump, JSON.stringify(payload, null, 2), 'utf8');
      console.error(`Yanit yapisi taninamadi. Ham JSON yazildi: ${dump}`);
      console.error('Bu dosyayi paylasin; ayristirici ona gore yazilir (tahmin edilmeyecek).');
      process.exit(1);
    }
    rows.push(...found);
    pencere += 1;
    process.stdout.write(`\r${pencere} pencere, ${rows.length.toLocaleString('tr-TR')} satir...`);
    await new Promise((resolve) => { setTimeout(resolve, 300); });
  }

  // IKINCI SAVUNMA: pencere mantigi yine cakisirsa seri sessizce iki katina
  // cikmasin. Yinelenenler birebir ayni degeri tasiyordu, yani tekillestirmek
  // veri kaybettirmez.
  const benzersiz = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const key = String(row.date ?? '');
    if (key && !benzersiz.has(key)) benzersiz.set(key, row);
  }
  const tekil = [...benzersiz.values()];
  const atilan = rows.length - tekil.length;

  await fs.mkdir(OUT_DIR, { recursive: true });
  const outFile = path.join(OUT_DIR, 'epias-saatlik-tuketim.csv');
  await fs.writeFile(outFile, toCsv(tekil), 'utf8');
  if (atilan > 0) console.log(`${atilan.toLocaleString('tr-TR')} yinelenen zaman damgasi atildi.`);
  console.log(`Bitti. ${tekil.length.toLocaleString('tr-TR')} satir -> ${outFile}`);
  console.log(`Ticket basligi: ${usedHeader}. Kolonlar: ${Object.keys(tekil[0] ?? {}).join(', ')}`);
}

main().catch((error: unknown) => {
  // Hata metninde kimlik bilgisi tasinmaz.
  console.error(error instanceof Error ? error.message : 'Bilinmeyen hata.');
  process.exit(1);
});
