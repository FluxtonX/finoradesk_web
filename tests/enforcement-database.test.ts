import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
// Migration 019 on isolated PostgreSQL: legacy (mobile) RPC paths, not just web wrappers.
let db: PGlite, plain: string, paid: string, customer: string;
const owner = "10000000-0000-4000-8000-000000000031",
  invitee = "10000000-0000-4000-8000-000000000032",
  second = "10000000-0000-4000-8000-000000000033";
async function actor(id = owner) {
  await db.exec("set role authenticated");
  await db.query(
    `select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [id, JSON.stringify({ sub: id, aal: "aal1" })],
  );
}
// Trusted server/maintenance context: no end-user JWT.
async function trusted() {
  await db.exec("reset role");
  await db.query(
    `select set_config('request.jwt.claim.sub','',false),set_config('request.jwt.claims','',false)`,
  );
}
async function subscription(plan: string, status: string, periodEnd: string) {
  await trusted();
  await db.query(
    `update public.web_billing_profiles set plan_id=$2,status=$3,current_period_end=now()+$4::interval where organization_id=$1`,
    [paid, plan, status, periodEnd],
  );
  await actor();
}
const contact = (org: string) =>
  db.query(
    `insert into public.contacts(organization_id,type,name,email) values($1,'customer','Buyer','buyer@example.test')`,
    [org],
  );
const invite = (org: string, email: string) =>
  db.query(`select public.invite_member($1,$2,'member') as token`, [
    org,
    email,
  ]) as Promise<{ rows: { token: string }[] }>;
const draft = (org: string, customerId: string) =>
  db.query<{ id: string }>(
    `select public.save_invoice($1,null,$2,current_date,current_date+14,$3) as id`,
    [
      org,
      customerId,
      JSON.stringify([
        {
          description: "Service",
          quantity: "1",
          unit_cents: 10000,
          tax_mode: "exclusive",
        },
      ]),
    ],
  );
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
    insert into auth.users values('${owner}','owner@example.test',now()),('${invitee}','invitee@example.test',now()),('${second}','second@example.test',now());`);
  for (const migration of [
    "202610140001_foundation.sql",
    "202610140002_invoicing.sql",
    "202610140009_idempotent_drafts.sql",
    "202610150012_web_billing.sql",
  ])
    await db.exec(
      await readFile(`../supabase/migrations/${migration}`, "utf8"),
    );
  // Minimal expense/receipt tables; their own mutation rules are unchanged by 019.
  await db.exec(
    `create table public.expenses(id uuid primary key default gen_random_uuid(),organization_id uuid not null references public.organizations(id),description text);
     create table public.receipts(id uuid primary key default gen_random_uuid(),organization_id uuid not null references public.organizations(id),object_path text);
     grant select,insert,update on public.expenses,public.receipts to authenticated;`,
  );
  await db.exec(
    await readFile(
      "../supabase/migrations/202610200019_web_commercial_enforcement.sql",
      "utf8",
    ),
  );
  await actor();
  plain = (
    await db.query<{ id: string }>(
      `select public.create_organization('Mobile-only business') as id`,
    )
  ).rows[0].id;
  paid = (
    await db.query<{ id: string }>(
      `select public.create_organization('Web subscriber',null,true) as id`,
    )
  ).rows[0].id;
  customer = (
    await db.query<{ id: string }>(
      `insert into public.contacts(organization_id,type,name,email) values($1,'customer','Customer','customer@example.test') returning id`,
      [paid],
    )
  ).rows[0].id;
  await trusted();
  await db.query(
    `insert into public.web_billing_profiles(organization_id,stripe_customer_id,stripe_subscription_id,plan_id,status,current_period_end)
     values($1,'cus_enforce','sub_enforce','starter','active',now()+interval '1 month')`,
    [paid],
  );
  await actor();
});
afterAll(async () => {
  await db?.close();
});

describe("all-client commercial enforcement (migration 019)", () => {
  it("leaves businesses without a linked web subscription unchanged", async () => {
    await actor();
    for (const n of [1, 2, 3]) await invite(plain, `plain${n}@example.test`);
    await contact(plain);
    const pending = await db.query<{ n: number }>(
      `select count(*)::int as n from public.organization_invitations where organization_id=$1`,
      [plain],
    );
    expect(pending.rows[0].n).toBe(3);
  });

  it("enforces seats on the legacy invite, accept and member RPCs", async () => {
    await subscription("starter", "active", "1 month");
    await expect(invite(paid, "invitee@example.test")).rejects.toThrow(
      "no available seats",
    );
    await subscription("growth", "active", "1 month");
    const token = (await invite(paid, "invitee@example.test")).rows[0].token;
    await actor(invitee);
    await db.query(`select public.accept_invitation($1)`, [token]);
    await actor();
    await db.query(`select public.set_member_role($1,$2,'member',false)`, [
      paid,
      invitee,
    ]);
    await subscription("starter", "active", "1 month");
    await expect(
      db.query(`select public.set_member_role($1,$2,'member',true)`, [
        paid,
        invitee,
      ]),
    ).rejects.toThrow("no available seats");
    // Role changes and removals never need spare capacity.
    await subscription("growth", "active", "1 month");
    await db.query(`select public.set_member_role($1,$2,'viewer',true)`, [
      paid,
      invitee,
    ]);
    await subscription("starter", "active", "1 month");
    await db.query(`select public.set_member_role($1,$2,'member',true)`, [
      paid,
      invitee,
    ]);
    await db.query(`select public.set_member_role($1,$2,'member',false)`, [
      paid,
      invitee,
    ]);
  });

  it("permits financial writes while the subscription is active", async () => {
    await subscription("growth", "active", "1 month");
    await contact(paid);
    const id = (await draft(paid, customer)).rows[0].id;
    await db.query(`select public.issue_invoice($1,$2)`, [paid, id]);
    await db.query(
      `select public.record_payment($1,$2,500,current_date,'Part',$3)`,
      [paid, id, randomUUID()],
    );
    // Unpaid issued invoice used to check voiding after lapse.
    const unpaid = (await draft(paid, customer)).rows[0].id;
    await db.query(`select public.issue_invoice($1,$2)`, [paid, unpaid]);
  });

  it("blocks every financial write path once the subscription lapses, keeping reads", async () => {
    for (const [status, end] of [
      ["canceled", "1 month"],
      ["past_due", "1 month"],
      ["active", "-1 day"],
    ]) {
      await subscription("growth", status, end);
      await expect(contact(paid)).rejects.toThrow("not active");
      await expect(draft(paid, customer)).rejects.toThrow("not active");
      await expect(
        db.query(
          `insert into public.expenses(organization_id,description) values($1,'Fuel')`,
          [paid],
        ),
      ).rejects.toThrow("not active");
      await expect(
        db.query(
          `insert into public.receipts(organization_id,object_path) values($1,'x')`,
          [paid],
        ),
      ).rejects.toThrow("not active");
      await expect(invite(paid, "second@example.test")).rejects.toThrow(
        "Review the business subscription",
      );
    }
    const issued = await db.query<{ id: string }>(
      `select i.id from public.invoices i where i.organization_id=$1 and i.state='issued'
       order by exists(select 1 from public.invoice_payments p where p.invoice_id=i.id) desc`,
      [paid],
    );
    await expect(
      db.query(
        `select public.record_payment($1,$2,100,current_date,'Late',$3)`,
        [paid, issued.rows[0].id, randomUUID()],
      ),
    ).rejects.toThrow("not active");
    await expect(
      db.query(`select public.void_invoice($1,$2,'Mistaken invoice')`, [
        paid,
        issued.rows[1].id,
      ]),
    ).rejects.toThrow("not active");
    const reads = await db.query<{ n: number }>(
      `select count(*)::int as n from public.contacts where organization_id=$1`,
      [paid],
    );
    expect(reads.rows[0].n).toBeGreaterThan(0);
    // Other businesses are unaffected.
    await contact(plain);
  });

  it("does not block trusted server work without an end-user session", async () => {
    await subscription("growth", "canceled", "1 month");
    await trusted();
    await contact(paid);
    await actor();
  });
});
