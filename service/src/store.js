// D1 storage. The only tables: checkins and send_counts. See ../schema.sql.
export function d1Store(db) {
  return {
    async addCheckin({ email, sentOn, code }) {
      // One record per person: a new sign-up replaces the old one.
      await db.batch([
        db.prepare('DELETE FROM checkins WHERE email = ?').bind(email),
        db.prepare('INSERT INTO checkins (code, email, sent_on, sent7, sent30) VALUES (?, ?, ?, 0, 0)').bind(code, email, sentOn)
      ]);
    },
    async listCheckins() {
      const r = await db.prepare('SELECT code, email, sent_on AS sentOn, sent7, sent30 FROM checkins').all();
      return r.results || [];
    },
    async markSent7(code) { await db.prepare('UPDATE checkins SET sent7 = 1 WHERE code = ?').bind(code).run(); },
    async deleteByCode(code) { await db.prepare('DELETE FROM checkins WHERE code = ?').bind(code).run(); },
    async bump(key, day) {
      const r = await db.prepare('INSERT INTO send_counts (key, day, n) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n').bind(key, day).first();
      return r ? r.n : 1;
    },
    async clearCountersBefore(day) { await db.prepare('DELETE FROM send_counts WHERE day < ?').bind(day).run(); }
  };
}

// Same interface, in memory. For tests.
export function memoryStore() {
  const checkins = new Map(), counts = new Map();
  return {
    checkins, counts,
    async addCheckin({ email, sentOn, code }) {
      for (const [c, r] of checkins) if (r.email === email) checkins.delete(c);
      checkins.set(code, { code, email, sentOn, sent7: 0, sent30: 0 });
    },
    async listCheckins() { return [...checkins.values()].map(r => ({ ...r })); },
    async markSent7(code) { const r = checkins.get(code); if (r) r.sent7 = 1; },
    async deleteByCode(code) { checkins.delete(code); },
    async bump(key, day) { const r = counts.get(key) || { day, n: 0 }; r.n++; counts.set(key, r); return r.n; },
    async clearCountersBefore(day) { for (const [k, r] of counts) if (r.day < day) counts.delete(k); }
  };
}
