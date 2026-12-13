-- Lock parents in the same order for stream, backfill and repair. All child sets
-- are replaced in the same transaction. Any failing insert restores the old data.
create or replace function archive.replace_rich_payloads(p_guild_id text, p_items jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  item jsonb;
  mid text;
  n integer;
  embeds integer := 0;
  components integer := 0;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 100 then
    raise exception 'invalid archive batch';
  end if;
  for item in select value from jsonb_array_elements(p_items) order by value->>'message_id' loop
    mid := item->>'message_id';
    perform 1 from archive.messages m where m.guild_id = p_guild_id and m.message_id = mid
      and m.tombstoned is false and (m.edited_at is null or m.edited_at <= (item->>'edited_at')::timestamptz)
      for update;
    if not found then continue; end if;
    if jsonb_typeof(item->'embeds') is distinct from 'array'
       or jsonb_typeof(item->'components') is distinct from 'array'
       or jsonb_typeof(item->'rendered_text') is distinct from 'string' then
      raise exception 'invalid archive payload';
    end if;
    delete from archive.message_embeds where message_id = mid;
    delete from archive.message_components where message_id = mid;
    insert into archive.message_embeds
      (message_id, embed_index, embed_type, title, description, url, color, embed_timestamp,
       author, footer, fields, image, thumbnail, video, provider, raw)
    select mid, e.embed_index, e.embed_type, e.title, e.description, e.url, e.color, e.embed_timestamp,
           e.author, e.footer, e.fields, e.image, e.thumbnail, e.video, e.provider, e.raw
      from jsonb_populate_recordset(null::archive.message_embeds, item->'embeds') e;
    get diagnostics n = row_count;
    embeds := embeds + n;
    insert into archive.message_components(message_id, component_index, component_type, text_projection, raw)
    select mid, c.component_index, c.component_type, c.text_projection, c.raw
      from jsonb_populate_recordset(null::archive.message_components, item->'components') c;
    get diagnostics n = row_count;
    components := components + n;
    insert into archive.message_rich_text(message_id, rendered_text, updated_at)
      values(mid, item->>'rendered_text', now())
      on conflict (message_id) do update set rendered_text = excluded.rendered_text, updated_at = now();
  end loop;
  return jsonb_build_object('embeds', embeds, 'components', components);
end;
$$;
revoke all on function archive.replace_rich_payloads(text, jsonb) from public, anon, authenticated;
grant execute on function archive.replace_rich_payloads(text, jsonb) to service_role;
