import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";
import { sanitizeUntrusted } from "./domain/rules.ts";

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, email TEXT UNIQUE, pw_hash TEXT, pw_salt TEXT, name TEXT,
  address TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, city TEXT NOT NULL,
  diet TEXT NOT NULL, allergens TEXT NOT NULL DEFAULT '[]', budget INTEGER NOT NULL DEFAULT 500,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens(
  hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), label TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS restaurants(
  id TEXT PRIMARY KEY, name TEXT, city TEXT, cuisine TEXT, description TEXT, description_clean TEXT,
  description_flagged INTEGER, lat REAL, lng REAL, rating REAL, open_hours TEXT, is_open INTEGER, price_band INTEGER);
CREATE INDEX IF NOT EXISTS idx_rest_city ON restaurants(city);
CREATE TABLE IF NOT EXISTS dishes(
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT, veg_type TEXT,
  jain_friendly INTEGER, spice_level INTEGER, allergens TEXT, price INTEGER, prep_minutes INTEGER, rating REAL);
CREATE INDEX IF NOT EXISTS idx_dish_rest ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS cart_items(
  user_id TEXT NOT NULL REFERENCES users(id), dish_id TEXT NOT NULL REFERENCES dishes(id), qty INTEGER NOT NULL,
  PRIMARY KEY(user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, cart_hash TEXT NOT NULL, total INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER, order_id TEXT, superseded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL, items TEXT NOT NULL,
  subtotal INTEGER NOT NULL, delivery_fee INTEGER NOT NULL, total INTEGER NOT NULL, address TEXT NOT NULL,
  eta_minutes INTEGER NOT NULL, prep_minutes INTEGER NOT NULL, status TEXT NOT NULL, placed_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);
CREATE TABLE IF NOT EXISTS order_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS genie_conv(
  user_id TEXT PRIMARY KEY, messages TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
`;

export function openDb(path = config.dbPath): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  db.exec(SCHEMA);
  seedIfEmpty(db);
  return db;
}

function seedIfEmpty(db: DB) {
  const n = (db.prepare("SELECT COUNT(*) c FROM restaurants").get() as { c: number }).c;
  if (n > 0) return;
  const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
  const restaurants = load("restaurants.json"), dishes = load("dishes.json");
  const insR = db.prepare("INSERT INTO restaurants VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const insD = db.prepare("INSERT INTO dishes VALUES(?,?,?,?,?,?,?,?,?,?)");
  db.exec("BEGIN");
  try {
    for (const r of restaurants) {
      const s = sanitizeUntrusted(r.description);
      insR.run(r.id, r.name, r.city, r.cuisine, r.description, s.text, s.flagged ? 1 : 0, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    }
    for (const d of dishes) {
      insD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens), d.price, d.prep_minutes, d.rating);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function cityCentroid(db: DB, city: string): { city: string; lat: number; lng: number } | null {
  const row = db.prepare("SELECT city, AVG(lat) lat, AVG(lng) lng FROM restaurants WHERE LOWER(city)=LOWER(?) GROUP BY city").get(city.trim()) as any;
  return row ? { city: row.city, lat: row.lat, lng: row.lng } : null;
}
export function listCities(db: DB): string[] {
  return (db.prepare("SELECT DISTINCT city FROM restaurants ORDER BY city").all() as any[]).map((r) => r.city);
}
