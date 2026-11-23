-- ============================================================================
-- Vidziko Bundles Solutions — Supabase PostgreSQL Schema & RLS Setup
-- Run this script once in your Supabase Dashboard -> SQL Editor.
-- All statements are idempotent (safe to re-run).
-- ============================================================================

create extension if not exists "pgcrypto";

-- Helper trigger function for automatic updated_at timestamps
create or replace function public.set_row_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = timezone('utc', now());
  return new;
end;
$$;

-- Helper function to check whether the current authenticated JWT belongs to an admin
create or replace function public.is_vidziko_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    exists(select 1 from public.admins a where a.id = auth.uid()::text)
    or exists(
      select 1 from public.users u
      where u.id = auth.uid()::text
        and u.status = 'approved'
        and u.role in ('admin', 'super_admin', 'manager')
    ),
    false
  );
$$;

-- 1. USERS (User accounts linked to Supabase Auth UUIDs or admin-provisioned records)
create table if not exists public.users (
  id text primary key,
  uid text,
  email text,
  auth_email text,
  phone text,
  display_name text,
  photo_url text,
  status text not null default 'pending',
  role text not null default 'user',
  referral_code text,
  account_intent text default 'customer',
  store_id text,
  store_slug text,
  store_number text,
  email_verified boolean default false,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_users_email on public.users (lower(email));
create index if not exists idx_users_store_id on public.users (store_id);
create index if not exists idx_users_role_status on public.users (role, status);

-- 2. BUNDLES (Offers & Products catalog)
create table if not exists public.bundles (
  id text primary key,
  name text not null,
  category text not null default 'data',
  offer_category text default 'bingwa',
  network text not null default 'saf',
  network_name text default 'Safaricom',
  validity text not null default '24 hours',
  price numeric not null default 0,
  tag text default '',
  active boolean not null default true,
  sort_order integer not null default 99,
  store_id text,
  store_owner_uid text,
  availability_type text default 'always',
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_bundles_store_id on public.bundles (store_id);
create index if not exists idx_bundles_network_cat on public.bundles (network, category);
create index if not exists idx_bundles_active on public.bundles (active);

-- 3. ORDERS (Telecom bundle, airtime & store subscription orders + M-Pesa receipts)
create table if not exists public.orders (
  id text primary key,
  customer_type text default 'guest',
  user_id text,
  user_email text,
  purchase_type text default 'self',
  recipient_phone text not null,
  payer_phone text,
  payment_method_type text default 'till',
  shortcode_used text,
  account_reference text,
  checkout_request_id text,
  mpesa_ref text,
  callback_confirmed boolean default false,
  bundle_id text,
  bundle_name text not null,
  network text not null default 'Safaricom',
  category text not null default 'data',
  amount numeric not null default 0,
  referral_code text,
  discount_amount numeric default 0,
  store_id text,
  store_name text,
  status text not null default 'pending',
  failure_message text,
  airtime_status text,
  airtime_provider text,
  airtime_dispatch_ref text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_orders_user_id on public.orders (user_id);
create index if not exists idx_orders_store_id on public.orders (store_id);
create index if not exists idx_orders_checkout_req on public.orders (checkout_request_id);
create index if not exists idx_orders_mpesa_ref on public.orders (mpesa_ref);
create index if not exists idx_orders_status on public.orders (status);
create index if not exists idx_orders_created_at on public.orders (created_at desc);

-- 4. STORES (Multi-tenant storefronts)
create table if not exists public.stores (
  id text primary key,
  slug text unique,
  store_number text,
  name text not null,
  owner_uid text,
  owner_email text,
  contact_email text,
  contact_phone text,
  verified boolean default false,
  active boolean default true,
  total_sales numeric default 0,
  orders_count integer default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_stores_owner_uid on public.stores (owner_uid);
create index if not exists idx_stores_owner_email on public.stores (lower(owner_email));

-- 5. REFERRAL CODES
create table if not exists public.referral_codes (
  id text primary key,
  code text not null,
  assigned_user_id text,
  active boolean default true,
  usage_count integer default 0,
  total_earnings numeric default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_referrals_code on public.referral_codes (upper(code));

-- 6. SITE SETTINGS & ROLES
create table if not exists public.site_settings (
  id text primary key,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

create table if not exists public.roles (
  id text primary key,
  role_id text,
  name text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

-- 7. SUBSCRIPTION PLANS
create table if not exists public.subscription_plans (
  id text primary key,
  name text,
  price numeric default 0,
  duration_days integer default 30,
  active boolean default true,
  sort_order integer default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

-- 8. REVIEWS
create table if not exists public.reviews (
  id text primary key,
  bundle_id text,
  user_id text,
  rating integer,
  hidden boolean default false,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_reviews_bundle_id on public.reviews (bundle_id);

-- 9. PAYMENT CALLBACKS (Daraja STK Callback Idempotency & Reconciliation)
create table if not exists public.payment_callbacks (
  id text primary key,
  checkout_request_id text,
  order_id text,
  mpesa_ref text,
  status text default 'pending',
  callback_confirmed boolean default false,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

-- 10. ACCOUNT LOOKUPS & CHANGE REQUESTS & DELETED ACCOUNTS
create table if not exists public.account_lookups (
  id text primary key,
  type text,
  uid text,
  auth_email text,
  active boolean default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

create table if not exists public.account_change_requests (
  id text primary key,
  uid text,
  status text default 'pending',
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_acr_uid on public.account_change_requests (uid);

create table if not exists public.deleted_accounts (
  id text primary key,
  uid text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

-- 11. ADMINS & SERVER API KEYS
create table if not exists public.admins (
  id text primary key,
  uid text,
  email text,
  role text default 'admin',
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

create table if not exists public.api_keys (
  id text primary key,
  key_id text,
  name text,
  enabled boolean default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);

-- 12. STORE OWNER WALLETS & WALLET TRANSACTIONS (KSh 10 Min Withdrawal)
create table if not exists public.store_wallets (
  id text primary key,
  uid text,
  store_id text,
  store_name text,
  owner_email text,
  balance numeric not null default 0,
  total_credited numeric not null default 0,
  total_withdrawn numeric not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_store_wallets_store_id on public.store_wallets (store_id);

create table if not exists public.wallet_transactions (
  id text primary key,
  uid text not null,
  store_id text,
  type text not null,
  amount numeric not null default 0,
  status text not null default 'pending',
  phone text,
  mpesa_receipt text,
  week_label text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  payload jsonb not null default '{}'::jsonb
);
create index if not exists idx_wallet_tx_uid on public.wallet_transactions (uid);
create index if not exists idx_wallet_tx_status on public.wallet_transactions (status);

-- Triggers for updated_at across all tables
do $$
declare
  t text;
  tables text[] := array[
    'users', 'bundles', 'orders', 'stores', 'referral_codes',
    'site_settings', 'roles', 'subscription_plans', 'reviews',
    'payment_callbacks', 'account_lookups', 'account_change_requests',
    'deleted_accounts', 'admins', 'api_keys', 'store_wallets', 'wallet_transactions'
  ];
begin
  foreach t in array tables loop
    execute format('drop trigger if exists trg_%s_updated_at on public.%I', t, t);
    execute format(
      'create trigger trg_%s_updated_at before update on public.%I for each row execute function public.set_row_updated_at()',
      t, t
    );
  end loop;
end $$;

-- ============================================================================
-- ROW LEVEL SECURITY (RLS)
-- Server backend uses secret_key (service_role) which bypasses RLS while enforcing
-- strict RBAC in backend API handlers. Enabling RLS protects direct browser calls
-- made with publishable_key.
-- ============================================================================
alter table public.users enable row level security;
alter table public.bundles enable row level security;
alter table public.orders enable row level security;
alter table public.stores enable row level security;
alter table public.referral_codes enable row level security;
alter table public.site_settings enable row level security;
alter table public.roles enable row level security;
alter table public.subscription_plans enable row level security;
alter table public.reviews enable row level security;
alter table public.payment_callbacks enable row level security;
alter table public.account_lookups enable row level security;
alter table public.account_change_requests enable row level security;
alter table public.deleted_accounts enable row level security;
alter table public.admins enable row level security;
alter table public.api_keys enable row level security;
alter table public.store_wallets enable row level security;
alter table public.wallet_transactions enable row level security;

-- Public read access for storefront catalog & public config
drop policy if exists "Public read bundles" on public.bundles;
create policy "Public read bundles" on public.bundles for select using (true);

drop policy if exists "Public read stores" on public.stores;
create policy "Public read stores" on public.stores for select using (true);

drop policy if exists "Public read site_settings" on public.site_settings;
create policy "Public read site_settings" on public.site_settings for select using (true);

drop policy if exists "Public read roles" on public.roles;
create policy "Public read roles" on public.roles for select using (true);

drop policy if exists "Public read subscription_plans" on public.subscription_plans;
create policy "Public read subscription_plans" on public.subscription_plans for select using (true);

drop policy if exists "Public read visible reviews" on public.reviews;
create policy "Public read visible reviews" on public.reviews for select using (hidden = false or public.is_vidziko_admin());

-- Users & private data restricted to owner or admin
drop policy if exists "Users read own profile or admin" on public.users;
create policy "Users read own profile or admin" on public.users for select
  using (auth.uid()::text = id or public.is_vidziko_admin());

drop policy if exists "Orders read own store or admin" on public.orders;
create policy "Orders read own store or admin" on public.orders for select
  using (
    auth.uid()::text = user_id
    or public.is_vidziko_admin()
    or exists(select 1 from public.stores s where s.id = orders.store_id and s.owner_uid = auth.uid()::text)
  );

drop policy if exists "Wallets read own or admin" on public.store_wallets;
create policy "Wallets read own or admin" on public.store_wallets for select
  using (auth.uid()::text = id or public.is_vidziko_admin());

drop policy if exists "Wallet tx read own or admin" on public.wallet_transactions;
create policy "Wallet tx read own or admin" on public.wallet_transactions for select
  using (auth.uid()::text = uid or public.is_vidziko_admin());

-- Lock down api_keys and admins strictly to backend service role / admins
drop policy if exists "Admins only api_keys" on public.api_keys;
create policy "Admins only api_keys" on public.api_keys for all using (false);
