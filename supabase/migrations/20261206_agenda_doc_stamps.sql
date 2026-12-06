-- Carimbos leves da agenda (06/12/2026). Só ADITIVA: não altera nem apaga nada
-- em agenda_documents.
-- O app passou a ouvir o realtime desta tabela (documento + versão, poucos
-- bytes) em vez de agenda_documents, cuja linha "tasks" tem ~1,2 MB e era
-- reenviada inteira a cada mudança para cada aparelho conectado.

create table if not exists public.agenda_doc_stamps (
  user_id uuid not null,
  document_key text not null,
  version bigint not null,
  device_id text,
  updated_at timestamptz not null default now(),
  primary key (user_id, document_key)
);

alter table public.agenda_doc_stamps enable row level security;

-- Mesma regra de leitura de agenda_documents (dono ou membro do workspace).
drop policy if exists agenda_doc_stamps_select on public.agenda_doc_stamps;
create policy agenda_doc_stamps_select on public.agenda_doc_stamps
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or exists (
      select 1 from public.agenda_workspaces w
      join public.agenda_workspace_members m on m.workspace_id = w.id
      where w.owner_user_id = agenda_doc_stamps.user_id and m.user_id = (select auth.uid())
    )
  );

-- Só o gatilho escreve.
revoke insert, update, delete, truncate on public.agenda_doc_stamps from anon, authenticated;

create or replace function public.agenda_doc_stamp()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.agenda_doc_stamps (user_id, document_key, version, device_id, updated_at)
  values (new.user_id, new.document_key, new.version, new.device_id, new.updated_at)
  on conflict (user_id, document_key) do update
    set version = excluded.version, device_id = excluded.device_id, updated_at = excluded.updated_at;
  return null;
end;
$$;

revoke execute on function public.agenda_doc_stamp() from public, anon, authenticated;

drop trigger if exists agenda_documents_stamp on public.agenda_documents;
create trigger agenda_documents_stamp
  after insert or update on public.agenda_documents
  for each row execute function public.agenda_doc_stamp();

insert into public.agenda_doc_stamps (user_id, document_key, version, device_id, updated_at)
select user_id, document_key, version, device_id, updated_at from public.agenda_documents
on conflict (user_id, document_key) do nothing;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'agenda_doc_stamps'
  ) then
    alter publication supabase_realtime add table public.agenda_doc_stamps;
  end if;
end $$;
