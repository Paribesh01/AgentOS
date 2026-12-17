// A stand-in for your real systems (order DB, helpdesk, payments), kept in a JSON file
// so you can see exactly which side effects happened.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

interface Data {
  orders: Record<string, { id: string; customer: string; item: string; amount: number; status: string }>;
  tickets: Array<{ id: string; title: string; body: string; key: string }>;
  refunds: Array<{ orderId: string; amount: number; key: string; at: string }>;
}

const FILE = "data/db.json";
const seed: Data = {
  orders: {
    "A-1001": { id: "A-1001", customer: "dana@example.com", item: "Mechanical keyboard", amount: 129, status: "delivered" },
    "A-1002": { id: "A-1002", customer: "sam@example.com", item: "USB-C hub", amount: 49, status: "delivered, damaged" },
  },
  tickets: [],
  refunds: [],
};

export function load(): Data {
  if (!existsSync(FILE)) save(seed);
  return JSON.parse(readFileSync(FILE, "utf8")) as Data;
}

export function save(d: Data): void {
  mkdirSync("data", { recursive: true });
  writeFileSync(FILE, JSON.stringify(d, null, 2));
}
