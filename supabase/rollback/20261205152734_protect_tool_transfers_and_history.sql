begin;

drop function public.get_tool_history_participants(uuid);
drop function vekont_private.tool_history_participants(uuid);
drop function vekont_private.resolve_history_names(uuid[]);
drop schema vekont_private;
drop role vekont_history_reader;

revoke insert (
  name, manufacturer, model, serial_number, serial_note, category, photo_path,
  label_photo_path, condition, registration_status, purchase_date, warranty_until,
  service_due, notes
), update (
  name, manufacturer, model, serial_number, serial_note, category, photo_path,
  label_photo_path, condition, registration_status, purchase_date, warranty_until,
  service_due, notes
) on public.tools from authenticated;

grant insert, update on public.tools to authenticated;
notify pgrst, 'reload schema';

commit;
