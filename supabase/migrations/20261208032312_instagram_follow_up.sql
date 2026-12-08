-- Pair a fresh owner note with the preceding reel in the same Instagram DM.
-- Existing captures and jobs are not rewritten by this migration.
create or replace function public.ingest_meta_batch(
  p_owner uuid, p_batch_key text, p_payload jsonb, p_messages jsonb
) returns void language plpgsql security definer set search_path=public as $$
declare
  m jsonb;
  rid uuid;
  cid uuid;
  target_id uuid;
  note text;
  recipient text;
  sent timestamptz;
  prior_sent timestamptz;
  prior_message text;
  reply_message text;
  wait_for_note boolean;
begin
  perform 1 from owner_profiles where id=p_owner for update;
  if not found then raise exception 'Owner profile missing'; end if;
  insert into raw_events(provider,event_id,disposition,payload)
    values('instagram','batch:'||p_batch_key,'envelope',p_payload)
    on conflict(event_id) do nothing;

  for m in select value from jsonb_array_elements(p_messages) with ordinality
    order by value->>'sentAt' nulls last, ordinality
  loop
    rid := null;
    insert into raw_events(provider,event_id,message_id,sender_id,disposition,payload)
      values('instagram',m->>'eventId',m->>'messageId',m->>'senderId',m->>'disposition',m->'raw')
      on conflict(event_id) do nothing returning id into rid;
    if rid is null or m->>'disposition' is distinct from 'accepted' then continue; end if;

    note := nullif(btrim(m->>'text'), '');
    recipient := nullif(m#>>'{raw,recipient,id}', '');
    sent := nullif(m->>'sentAt','')::timestamptz;
    reply_message := nullif(m#>>'{raw,message,reply_to,mid}', '');
    wait_for_note := note is null and recipient is not null and sent is not null and exists (
      select 1 from jsonb_array_elements(coalesce(m->'attachments','[]'::jsonb)) a
      where a->>'type'='ig_reel'
         or (a->>'type' in ('share','ig_post') and a->>'url' ~* '^https://(www\.)?instagram\.com/reel/')
    );

    if note is not null and length(note)<=4000 and recipient is not null and sent is not null
       and jsonb_array_length(coalesce(m->'attachments','[]'::jsonb))=0
       and note !~ '^/' and note !~* '(https?://|www\.)' then
      -- Consider only the latest received capture in this conversation, never
      -- skip a newer message to guess at an older reel.
      select c.id, (c.input_data->>'sentAt')::timestamptz, c.input_data->>'messageId'
        into target_id, prior_sent, prior_message
      from captures c
      where c.owner_id=p_owner and c.source_kind='instagram_dm'
        and c.input_data->>'senderId'=m->>'senderId'
        and c.input_data#>>'{raw,recipient,id}'=recipient
        and c.created_at >= now()-interval '2 minutes'
        and c.input_data->>'sentAt' is not null
      order by c.input_data->>'sentAt' desc, c.created_at desc, c.id desc
      limit 1;

      if target_id is not null and sent>=prior_sent and sent-prior_sent<=interval '2 minutes'
         and (reply_message is null or reply_message=prior_message) then
        -- Lock the job first. Never change a capture a worker has already claimed.
        perform 1 from jobs j where j.capture_id=target_id and j.kind='process_capture'
          and j.revision=1 and j.status='queued' and j.attempt=0 and j.run_after>now()
          for update;
        if found then
          update captures set owner_note=note, explicit_intent=note, updated_at=now(),
            input_data=input_data || jsonb_build_object('followUpEventId',m->>'eventId')
            where id=target_id and revision=1 and owner_note is null and state='received'
              and input_data->>'awaitingFollowUp'='true';
          if found then
            update jobs set run_after=now() where capture_id=target_id and revision=1
              and kind='process_capture' and status='queued';
            insert into audit_log(owner_id,actor,event,subject_type,subject_id,detail)
              values(p_owner,'instagram','follow_up_attached','capture',target_id,
                jsonb_build_object('raw_event_id',rid));
            continue;
          end if;
        end if;
      end if;
    end if;

    insert into captures(owner_id,raw_event_id,source_kind,owner_note,input_data)
      values(p_owner,rid,'instagram_dm',note,
        case when wait_for_note then m || '{"awaitingFollowUp":true}'::jsonb else m end)
      returning id into cid;
    insert into jobs(capture_id,kind,idempotency_key,run_after)
      values(cid,'process_capture',cid||':1',now()+case when wait_for_note then interval '2 minutes' else interval '0' end);
  end loop;
end;
$$;

revoke all on function public.ingest_meta_batch(uuid,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.ingest_meta_batch(uuid,text,jsonb,jsonb) to service_role;
