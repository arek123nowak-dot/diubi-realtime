#!/usr/bin/env node
// Manual plan switch - run this directly on the server (node scripts/set-plan.js
// email@example.com pro) until Stripe is wired up to call accounts.setPlan()
// itself from a webhook. Deliberately a CLI script, not an HTTP endpoint -
// there's no admin auth system yet, and a plan-change endpoint reachable over
// the network would be a real privilege-escalation risk for zero benefit
// today (nobody but Arek can SSH in and run this anyway).
const { setPlanByEmail } = require("../accounts");

const [, , email, plan] = process.argv;

if (!email || !plan) {
  console.error("Uzycie: node scripts/set-plan.js <email> <free|pro>");
  process.exit(1);
}

const result = setPlanByEmail(email, plan);
if (result === "not_found") {
  console.error(`Nie znaleziono konta dla ${email}`);
  process.exit(1);
}
if (result === "bad_plan") {
  console.error(`Nieznany plan "${plan}" - uzyj "free" albo "pro"`);
  process.exit(1);
}
console.log(`OK: ${email} -> plan "${plan}"`);
