/**
 * Every table that belongs to an organisation has row-level security. Requests run as waypost_app, which
 * can only see rows of the organisation set for that transaction. A forgotten WHERE can't leak data.
 */
const ACCOUNTS = /* sql */ `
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

/** Viewer, member, manager, admin. Publishing is a separate permission, which admins always have. */
const ROLES = /* sql */ `
alter table memberships drop constraint if exists memberships_role_check;
alter table invites drop constraint if exists invites_role_check;
update memberships set role = case role when 'MEMBER' then 'VIEWER' when 'REVIEWER' then 'MEMBER' when 'EDITOR' then 'MANAGER' else role end;
update invites set role = case role when 'MEMBER' then 'VIEWER' when 'REVIEWER' then 'MEMBER' when 'EDITOR' then 'MANAGER' else role end;
alter table memberships add constraint memberships_role_check check (role in ('VIEWER','MEMBER','MANAGER','ADMIN'));
alter table invites add constraint invites_role_check check (role in ('VIEWER','MEMBER','MANAGER','ADMIN'));
alter table memberships add column can_publish boolean not null default false;
`;

const LIBRARY = /* sql */ `
create table items (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  kind text not null check (kind in ('PATHWAY','DOCUMENT')),
  type text not null check (type in ('PATHWAY','DOCUMENT','PROTOCOL','POLICY','PROCEDURE','GUIDELINE')),
  name text not null check (length(name) between 1 and 140),
  other_names text[] not null default '{}',
  labels text[] not null default '{}',
  summary text not null default '',
  status text not null default 'UNPUBLISHED' check (status in ('UNPUBLISHED','PUBLISHED')),
  archived boolean not null default false,
  requested boolean not null default false,
  review_on date,
  created_by int not null references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'PATHWAY') = (type = 'PATHWAY'))
);
create table versions (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  state text not null check (state in ('DRAFT','LIVE','PAST')),
  number text,
  content jsonb not null,
  revision int not null,
  notes text not null default '',
  authors jsonb not null default '[]',
  attached jsonb not null default '[]',
  published_by int references users,
  published_at timestamptz,
  check ((state = 'DRAFT') = (number is null)),
  unique (item_id, number)
);
create unique index one_draft on versions (item_id) where state = 'DRAFT';
create unique index one_live on versions (item_id) where state = 'LIVE';
create table saves (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  version_id int not null references versions on delete cascade,
  revision int not null,
  content jsonb not null,
  user_id int not null references users,
  why text not null default '',
  at timestamptz not null default now(),
  unique (item_id, revision)
);
create table item_people (
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  user_id int not null references users on delete cascade,
  role text not null check (role in ('OWNER','EDITOR','COMMENTER','VIEWER')),
  primary key (item_id, user_id)
);
create table stars (
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  user_id int not null references users on delete cascade,
  primary key (item_id, user_id)
);
create index items_org on items (org_id, updated_at desc);

-- Once a version is live its content can't change, whatever the code above it does.
create function keep_published() returns trigger language plpgsql as $$ begin
  if old.state <> 'DRAFT' and (new.content, new.number, new.notes, new.authors, new.attached, new.item_id) is distinct from (old.content, old.number, old.notes, old.authors, old.attached, old.item_id)
  then raise exception 'A published version cannot be changed'; end if;
  return new;
end $$;
create trigger keep_published before update on versions for each row execute function keep_published();
${ownOrg('items', 'select, insert, update')}
${ownOrg('versions', 'select, insert, update')}
${ownOrg('saves', 'select, insert')}
${ownOrg('item_people', 'select, insert, update, delete')}
${ownOrg('stars', 'select, insert, delete')}
grant select (can_publish), update (can_publish) on memberships to waypost_app;
`;

const PUBLISHING = /* sql */ `
alter table items add column remind_days int[] not null default '{}', add column remind_users int[] not null default '{}';
create table publish_drafts (
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  user_id int not null references users on delete cascade,
  answers jsonb not null,
  at timestamptz not null default now(),
  primary key (item_id, user_id)
);
create table publish_runs (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  user_id int not null references users,
  key text not null check (length(key) between 8 and 80),
  kind text not null check (kind in ('PUBLISH','REQUEST')),
  status text not null check (status in ('SCHEDULED','QUEUED','RUNNING','SUCCEEDED','FAILED','CANCELLED')),
  answers jsonb not null,
  scheduled_for timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  tries int not null default 0,
  problem text,
  result jsonb not null default '{}',
  -- What still has to happen after the release, such as telling people. Each is crossed off in the transaction that does it.
  todo text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (user_id, key)
);
create unique index one_active_run on publish_runs (item_id) where kind = 'PUBLISH' and status in ('SCHEDULED','QUEUED','RUNNING');
create index runs_waiting on publish_runs (status, scheduled_for);
create table notices (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  user_id int not null references users on delete cascade,
  item_id int references items on delete cascade,
  text text not null,
  link text not null,
  read boolean not null default false,
  at timestamptz not null default now()
);
create index notices_user on notices (user_id, org_id, id desc);
create table reminders_sent (
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  review_on date not null,
  days int not null,
  primary key (item_id, review_on, days)
);
${ownOrg('publish_drafts', 'select, insert, update, delete')}
${ownOrg('publish_runs', 'select, insert, update')}
${ownOrg('notices', 'select, insert, update')}
${ownOrg('reminders_sent', 'select, insert')}
`;

const TEAMWORK = /* sql */ `
alter table orgs add column resolve_comments boolean not null default false;
alter table orgs enable row level security;
create policy own_org on orgs using (id = nullif(current_setting('app.org', true), '')::int);
grant select, update (resolve_comments) on orgs to waypost_app;
alter table items add column needs_approval boolean not null default false;
create table comments (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  parent_id int references comments on delete cascade,
  -- The step's tracking number, so a comment stays with its step from version to version. Null means the whole item.
  track text,
  user_id int not null references users,
  text text not null check (length(text) between 1 and 4000),
  urgency text not null default 'NORMAL' check (urgency in ('LOW','NORMAL','HIGH')),
  assignee_id int references users,
  resolved_by int references users,
  resolved_at timestamptz,
  at timestamptz not null default now()
);
create index comments_item on comments (item_id, id);
create table approvals (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  version_id int not null references versions on delete cascade,
  user_id int not null references users on delete cascade,
  asked_by int not null references users,
  state text not null default 'WAITING' check (state in ('WAITING','APPROVED','CHANGES')),
  feedback text not null default '' check (length(feedback) <= 2000),
  -- The draft's revision when they answered. A later edit means they haven't seen the latest.
  revision int,
  asked_at timestamptz not null default now(),
  reminded_at timestamptz not null default now(),
  answered_at timestamptz,
  unique (version_id, user_id)
);
create table locks (
  item_id int primary key references items on delete cascade,
  org_id int not null references orgs on delete cascade,
  user_id int not null references users on delete cascade,
  tab text not null,
  timed boolean not null,
  active_at timestamptz not null default now()
);
${ownOrg('comments', 'select, insert, update, delete')}
${ownOrg('approvals', 'select, insert, update, delete')}
${ownOrg('locks', 'select, insert, update, delete')}
`;

const LEARNING = /* sql */ `
create table quizzes (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  name text not null,
  archived boolean not null default false,
  created_by int not null references users
);
create table questions (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  quiz_id int not null references quizzes on delete cascade,
  pos int not null,
  text text not null,
  choices jsonb not null,
  -- Set aside after an edit, and kept because somebody was asked it.
  retired boolean not null default false
);
create table assignments (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  quiz_id int not null references quizzes on delete cascade,
  user_id int not null references users on delete cascade,
  version_id int not null references versions on delete cascade,
  due_on date,
  assigned_by int not null references users,
  at timestamptz not null default now(),
  unique (quiz_id, user_id, version_id)
);
create table attempts (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  quiz_id int not null references quizzes on delete cascade,
  assignment_id int references assignments on delete set null,
  user_id int not null references users on delete cascade,
  n int not null,
  question_ids int[] not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  score int,
  unique (quiz_id, user_id, n)
);
create unique index one_open_attempt on attempts (quiz_id, user_id) where finished_at is null;
create table answers (
  org_id int not null references orgs on delete cascade,
  attempt_id int not null references attempts on delete cascade,
  question_id int not null references questions,
  choice int not null,
  is_right boolean not null,
  at timestamptz not null default now(),
  primary key (attempt_id, question_id)
);
${ownOrg('quizzes', 'select, insert, update')}
${ownOrg('questions', 'select, insert, update, delete')}
${ownOrg('assignments', 'select, insert, delete')}
${ownOrg('attempts', 'select, insert, update')}
${ownOrg('answers', 'select, insert')}
`;

const ASKING = /* sql */ `
alter table orgs add column ask_on boolean not null default false;
grant update (ask_on) on orgs to waypost_app;
create table passages (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  version_id int not null references versions on delete cascade,
  track text,
  title text not null,
  text text not null,
  search tsvector not null
);
create index passages_search on passages using gin (search);
create table asks (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  user_id int not null references users on delete cascade,
  question text not null,
  found boolean not null,
  answer text not null,
  sources jsonb not null,
  at timestamptz not null default now()
);
create index asks_recent on asks (user_id, at);
${ownOrg('passages', 'select, insert, delete')}
${ownOrg('asks', 'select, insert')}
`;

const SHARING = /* sql */ `
create table share_links (
  id int generated always as identity primary key,
  org_id int not null references orgs on delete cascade,
  item_id int not null references items on delete cascade,
  which text not null check (which in ('DRAFT','LIVE')),
  token_hash text not null unique,
  created_by int not null references users,
  opened int not null default 0,
  at timestamptz not null default now()
);
${ownOrg('share_links', 'select, insert, delete')}
`;

/** Turn on row-level security, so waypost_app only reaches rows of the current organisation. */
function ownOrg(table: string, rights: string) {
  return `alter table ${table} enable row level security;
create policy own_org on ${table} using (org_id = nullif(current_setting('app.org', true), '')::int);
grant ${rights} on ${table} to waypost_app;`;
}

/** Run in order, once each. Add to the end and never edit one that has shipped. */
export const MIGRATIONS = [ACCOUNTS, ROLES, LIBRARY, PUBLISHING, TEAMWORK, LEARNING, ASKING, SHARING];
