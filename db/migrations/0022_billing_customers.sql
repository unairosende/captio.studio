-- The Stripe customer of each organisation, from its first checkout.
--
-- Until now the customer was only remembered on the subscription row the
-- webhook writes. A checkout abandoned before that — the card declined, the tab
-- closed, a second thought about the plan — left nothing behind, so the next
-- attempt created another customer: two histories, two saved cards, one
-- organisation. Kept here at creation, whatever happens at Stripe afterwards.
create table if not exists billing_customers (
  org_id             text primary key references "organization" ("id") on delete cascade,
  stripe_customer_id text not null,
  created_at         timestamptz not null default now()
);

-- See 0020: said again rather than assumed from 0010's default privileges.
revoke all on billing_customers from anon, authenticated;
