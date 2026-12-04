import express = require('express');
import request = require('supertest');
import { gunzipSync } from 'zlib';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { responseCompression } from './compression';

const HOSTED_RESPONSE_LIMIT_BYTES = 32 * 1024 * 1024;

const place = (i: number) => ({
  type: 'Feature',
  id: `08f2a100d${String(i).padStart(10, '0')}`,
  geometry: { type: 'Point', coordinates: [-73.9840123 + i / 1e6, 40.7549876] },
  properties: {
    id: `08f2a100d${String(i).padStart(10, '0')}`,
    names: { primary: `Example Auto Repair and Collision Centre ${i}`, common: null, rules: null },
    categories: { primary: 'automotive_repair', alternate: ['auto_body_shop', 'car_window_tinting', 'tire_dealer_and_repair'] },
    basic_category: 'automotive_repair',
    taxonomy: { primary: 'automotive_repair', hierarchy: ['services_and_business', 'automotive', 'automotive_repair'], alternates: ['auto_body_shop'] },
    operating_status: 'open',
    brand: { names: { primary: 'Example Auto' }, wikidata: 'Q123456789' },
    confidence: 0.9512345678,
    websites: [`https://www.example-auto-repair-${i}.example.com/services/collision-repair`],
    socials: [`https://www.facebook.com/exampleautorepair${i}`, `https://www.instagram.com/exampleauto${i}`],
    emails: [`service.department${i}@example-auto-repair-and-collision.example.com`],
    phones: ['+12125550123', '+12125550199'],
    addresses: [{ freeform: `${1000 + i} West 42nd Street, Suite 200`, locality: 'New York', postcode: '10036', region: 'NY', country: 'US' }],
    sources: [
      { property: '', dataset: 'meta', record_id: `${9000000000000 + i}`, update_time: '2026-10-15T00:00:00.000Z', confidence: 0.95 },
      { property: '/properties/confidence', dataset: 'Microsoft', record_id: `${8000000000000 + i}`, update_time: '2026-09-01T00:00:00.000Z', confidence: 0.81 },
    ],
    version: 3,
    theme: 'places',
    type: 'place',
  },
});

function server(rows: number) {
  const app = express();
  app.use(responseCompression() as unknown as express.RequestHandler);
  app.get('/places', (_req, res) => {
    res.json({ type: 'FeatureCollection', features: Array.from({ length: rows }, (_, i) => place(i)) });
  });
  return app;
}

describe('response compression', () => {
  it('sends the largest page allowed (25,000 places) well under the hosted response limit', async () => {
    const listener = server(25000).listen(0);
    try {
      const { port } = listener.address() as AddressInfo;
      const { headers, body } = await new Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        http
          .get({ port, path: '/places', headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
          })
          .on('error', reject);
      });
      expect(headers['content-encoding']).toBe('gzip');
      const raw = gunzipSync(body);
      expect(raw.length).toBeGreaterThan(HOSTED_RESPONSE_LIMIT_BYTES);
      expect(body.length).toBeLessThan(HOSTED_RESPONSE_LIMIT_BYTES / 4);
      expect(JSON.parse(raw.toString()).features).toHaveLength(25000);
    } finally {
      listener.close();
    }
  }, 60000);

  it('leaves a response alone for a client that does not ask for compression', async () => {
    const res = await request(server(10)).get('/places').set('Accept-Encoding', 'identity');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.features).toHaveLength(10);
  });

  it('does not compress a tiny response', async () => {
    const res = await request(server(0)).get('/places').set('Accept-Encoding', 'gzip');
    expect(res.headers['content-encoding']).toBeUndefined();
  });
});
