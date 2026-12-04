-- v3.1: phone recorder apps can produce 3gp/aac/amr/m4a files; allow them in the private media bucket
update storage.buckets
set allowed_mime_types = array[
  'image/jpeg',
  'audio/webm','audio/mp4','audio/ogg','audio/aac','audio/3gpp','audio/amr',
  'audio/mpeg','audio/mp3','audio/wav','audio/x-m4a'
]
where id = 'media';
select id, allowed_mime_types from storage.buckets where id='media';
