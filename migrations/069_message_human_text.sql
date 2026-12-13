-- Whether a human member wrote the message body themselves through the message
-- routes (1). Everything else, platform notices, AI members, the secretary and
-- rows from before this column (NULL), is treated as composed by Aigile when
-- deciding what may leave for an external AI.
ALTER TABLE messages ADD COLUMN human_text INTEGER;
