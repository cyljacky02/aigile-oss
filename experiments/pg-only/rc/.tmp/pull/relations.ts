import { defineRelations } from "drizzle-orm";
import * as schema from "./schema";

export const relations = defineRelations(schema, (r) => ({
	card_attachmentsInEvalpg_2086_2_mxzuo0jn: {
		cardsInEvalpg_2086_2_mxzuo0jn: r.one.cardsInEvalpg_2086_2_mxzuo0jn({
			from: r.card_attachmentsInEvalpg_2086_2_mxzuo0jn.card_seq,
			to: r.cardsInEvalpg_2086_2_mxzuo0jn.seq
		}),
		docsInEvalpg_2086_2_mxzuo0jn: r.one.docsInEvalpg_2086_2_mxzuo0jn({
			from: r.card_attachmentsInEvalpg_2086_2_mxzuo0jn.doc_id,
			to: r.docsInEvalpg_2086_2_mxzuo0jn.id
		}),
		card_logInEvalpg_2086_2_mxzuo0jn: r.one.card_logInEvalpg_2086_2_mxzuo0jn({
			from: r.card_attachmentsInEvalpg_2086_2_mxzuo0jn.note_id,
			to: r.card_logInEvalpg_2086_2_mxzuo0jn.id
		}),
	},
	cardsInEvalpg_2086_2_mxzuo0jn: {
		card_attachmentsInEvalpg_2086_2_mxzuo0jns: r.many.card_attachmentsInEvalpg_2086_2_mxzuo0jn(),
		card_linksInEvalpg_2086_2_mxzuo0jns_from_seq: r.many.card_linksInEvalpg_2086_2_mxzuo0jn({
			alias: "card_linksInEvalpg_2086_2_mxzuo0jn_from_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
		card_linksInEvalpg_2086_2_mxzuo0jns_to_seq: r.many.card_linksInEvalpg_2086_2_mxzuo0jn({
			alias: "card_linksInEvalpg_2086_2_mxzuo0jn_to_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
		cardsInEvalpg_2086_2_mxzuo0jn_parent_seq: r.one.cardsInEvalpg_2086_2_mxzuo0jn({
			from: r.cardsInEvalpg_2086_2_mxzuo0jn.parent_seq,
			to: r.cardsInEvalpg_2086_2_mxzuo0jn.seq,
			alias: "cardsInEvalpg_2086_2_mxzuo0jn_parent_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
		cardsInEvalpg_2086_2_mxzuo0jns_parent_seq: r.many.cardsInEvalpg_2086_2_mxzuo0jn({
			alias: "cardsInEvalpg_2086_2_mxzuo0jn_parent_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
		cardsInEvalpg_2086_2_mxzuo0jn_release_card_seq: r.one.cardsInEvalpg_2086_2_mxzuo0jn({
			from: r.cardsInEvalpg_2086_2_mxzuo0jn.release_card_seq,
			to: r.cardsInEvalpg_2086_2_mxzuo0jn.seq,
			alias: "cardsInEvalpg_2086_2_mxzuo0jn_release_card_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
		cardsInEvalpg_2086_2_mxzuo0jns_release_card_seq: r.many.cardsInEvalpg_2086_2_mxzuo0jn({
			alias: "cardsInEvalpg_2086_2_mxzuo0jn_release_card_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
	},
	docsInEvalpg_2086_2_mxzuo0jn: {
		card_attachmentsInEvalpg_2086_2_mxzuo0jns: r.many.card_attachmentsInEvalpg_2086_2_mxzuo0jn(),
	},
	card_logInEvalpg_2086_2_mxzuo0jn: {
		card_attachmentsInEvalpg_2086_2_mxzuo0jns: r.many.card_attachmentsInEvalpg_2086_2_mxzuo0jn(),
	},
	card_linksInEvalpg_2086_2_mxzuo0jn: {
		cardsInEvalpg_2086_2_mxzuo0jn_from_seq: r.one.cardsInEvalpg_2086_2_mxzuo0jn({
			from: r.card_linksInEvalpg_2086_2_mxzuo0jn.from_seq,
			to: r.cardsInEvalpg_2086_2_mxzuo0jn.seq,
			alias: "card_linksInEvalpg_2086_2_mxzuo0jn_from_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
		cardsInEvalpg_2086_2_mxzuo0jn_to_seq: r.one.cardsInEvalpg_2086_2_mxzuo0jn({
			from: r.card_linksInEvalpg_2086_2_mxzuo0jn.to_seq,
			to: r.cardsInEvalpg_2086_2_mxzuo0jn.seq,
			alias: "card_linksInEvalpg_2086_2_mxzuo0jn_to_seq_cardsInEvalpg_2086_2_mxzuo0jn_seq"
		}),
	},
	human_intro_noticesInEvalpg_2086_2_mxzuo0jn: {
		messagesInEvalpg_2086_2_mxzuo0jn: r.one.messagesInEvalpg_2086_2_mxzuo0jn({
			from: r.human_intro_noticesInEvalpg_2086_2_mxzuo0jn.message_id,
			to: r.messagesInEvalpg_2086_2_mxzuo0jn.id
		}),
	},
	messagesInEvalpg_2086_2_mxzuo0jn: {
		human_intro_noticesInEvalpg_2086_2_mxzuo0jns: r.many.human_intro_noticesInEvalpg_2086_2_mxzuo0jn(),
	},
	participantsInEvalpg_2086_2_mxzuo0jn: {
		notificationsInEvalpg_2086_2_mxzuo0jns: r.many.notificationsInEvalpg_2086_2_mxzuo0jn({
			from: r.participantsInEvalpg_2086_2_mxzuo0jn.id.through(r.human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn.author_id),
			to: r.notificationsInEvalpg_2086_2_mxzuo0jn.id.through(r.human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn.notification_id)
		}),
		human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jns: r.many.human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn(),
	},
	notificationsInEvalpg_2086_2_mxzuo0jn: {
		participantsInEvalpg_2086_2_mxzuo0jns: r.many.participantsInEvalpg_2086_2_mxzuo0jn(),
		human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jns: r.many.human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn(),
	},
	human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn: {
		participantsInEvalpg_2086_2_mxzuo0jn: r.one.participantsInEvalpg_2086_2_mxzuo0jn({
			from: r.human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn.author_id,
			to: r.participantsInEvalpg_2086_2_mxzuo0jn.id
		}),
		notificationsInEvalpg_2086_2_mxzuo0jn: r.one.notificationsInEvalpg_2086_2_mxzuo0jn({
			from: r.human_intro_profile_noticesInEvalpg_2086_2_mxzuo0jn.notification_id,
			to: r.notificationsInEvalpg_2086_2_mxzuo0jn.id
		}),
	},
}))