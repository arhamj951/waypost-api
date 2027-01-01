/**
 * Every table that belongs to an organisation has row-level security. Requests run as waypost_app, which
 * can only see rows of the organisation set for that transaction. A forgotten WHERE can't leak data.
 */
export const SCHEMA = /* sql */ `
do $$ begin
  if not exists (select from pg_roles where rolname = 'waypost_app') then create role waypost_app nologin; end if;
  execute format('grant waypost_app to %I', current_user);
end $$;

create table if not exists orgs (
  id int generated always as identity primary key,
  name text not null check (length(name) between 1 and 80),
  created_at timestamptz not null default now()
);
create table if not exists users (
  id int generated always as identity primary key,
  email text not null unique check (email = lower(email)),
  name text not null check (length(name) between 1 and 80),
  password text not null,
  created_at timestamptz not null default now()
);
create table if not exists memberships (
  org_id int not null references orgs on delete cascade,
  user_id int not null references users on delete cascade,
  role text not null check (role in ('ADMIN','EDITOR','REVIEWER','MEMBER')),
  joined_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create table if not exists sessions (
  token_hash text primary key,
  user_id int not null references users on delete cascade,
  org_id int references orgs on delete set null,
  expires_at timestamptz not null
);
create table if not exists invites (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  email text not null check (email = lower(email)),
  role text not null check (role in ('ADMIN','EDITOR','REVIEWER','MEMBER')),
  token_hash text not null unique,
  invited_by int not null references users,
  expires_at timestamptz not null,
  unique (org_id, email)
);
create table if not exists activity (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  actor text not null,
  what text not null,
  at timestamptz not null default now()
);
create index if not exists sessions_user on sessions (user_id);
create index if not exists activity_org on activity (org_id, id desc);

alter table memberships enable row level security;
alter table invites enable row level security;
alter table activity enable row level security;
drop policy if exists own_org on memberships;
drop policy if exists own_org on invites;
drop policy if exists own_org on activity;
create policy own_org on memberships using (org_id = nullif(current_setting('app.org', true), '')::int);
create policy own_org on invites using (org_id = nullif(current_setting('app.org', true), '')::int);
create policy own_org on activity using (org_id = nullif(current_setting('app.org', true), '')::int);

grant select, update, delete on memberships to waypost_app;
grant select, insert, delete on invites to waypost_app;
grant select, insert on activity to waypost_app;
grant select (id, name, email) on users to waypost_app;
`;
