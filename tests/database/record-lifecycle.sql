-- Only for isolated, disposable databases with the fixture schema.
do $test$
declare
  note uuid := gen_random_uuid();
  memory uuid := gen_random_uuid();
  extra uuid := gen_random_uuid();
  payload jsonb := '[{"message_id":"one","embeds":[{"embed_index":0,"fields":[],"raw":{}}],"components":[{"component_index":0,"component_type":1,"raw":{}}],"rendered_text":"first"}]';
begin
  insert into public.muel_user_memos values (note,'owner','memo', memory);
  insert into public.muel_memory_entries values (memory, null, null, 'memo'), (extra, null, null, 'memo');
  insert into public.weave_nodes values
    ('user_memo','owner',jsonb_build_object('muel_user_memos_id',note)),
    ('user_memo','other',jsonb_build_object('muel_user_memos_id',note));
  delete from public.muel_user_memos where discord_user_id='other' and id=note;
  assert (select count(*) from public.weave_nodes)=2;
  delete from public.muel_user_memos where discord_user_id='owner' and id=note;
  assert (select count(*) from public.weave_nodes)=1;
  assert (select owner_user_id from public.weave_nodes)='other';
  assert (select count(*) from public.muel_memory_entries)=1;
  assert (select id from public.muel_memory_entries)=extra;

  insert into archive.messages values ('one','guild',false,null), ('two','guild',true,null);
  perform archive.replace_rich_payloads('wrong',payload);
  perform archive.replace_rich_payloads('guild',jsonb_set(payload,'{0,message_id}','"two"'));
  assert (select count(*) from archive.message_embeds)=0;
  perform archive.replace_rich_payloads('guild',payload);
  perform archive.replace_rich_payloads('guild',payload);
  assert (select count(*) from archive.message_embeds)=1;
  assert (select count(*) from archive.message_components)=1;
  begin
    perform archive.replace_rich_payloads('guild',jsonb_set(payload,'{0,components,0,component_type}','null'));
    raise exception 'invalid component accepted';
  exception when not_null_violation then null;
  end;
  assert (select count(*) from archive.message_components)=1;
  assert (select count(*) from archive.message_embeds)=1;
  update archive.messages set edited_at=now() where message_id='one';
  perform archive.replace_rich_payloads('guild',jsonb_set(payload,'{0,rendered_text}','"stale"'));
  assert (select rendered_text from archive.message_rich_text)='first';
  assert not has_function_privilege('anon','archive.replace_rich_payloads(text,jsonb)','execute');
  assert not has_function_privilege('authenticated','archive.replace_rich_payloads(text,jsonb)','execute');
end
$test$;
