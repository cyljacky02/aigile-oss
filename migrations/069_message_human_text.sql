-- How many leading characters of the message body a human member typed themselves
-- in a message route: the whole body, or the caption before the attachment
-- description Aigile appends. NULL means none: platform notices, AI members, the
-- secretary and rows from before this column count as composed by Aigile when
-- deciding what may leave for an external AI.
ALTER TABLE messages ADD COLUMN human_text INTEGER;
