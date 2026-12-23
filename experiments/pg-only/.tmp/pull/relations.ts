import { relations } from "drizzle-orm/relations";
import { cardsInEvalpg_2086_1_mxzunvrf, docsInEvalpg_2086_1_mxzunvrf, card_attachmentsInEvalpg_2086_1_mxzunvrf, card_logInEvalpg_2086_1_mxzunvrf, notificationsInEvalpg_2086_1_mxzunvrf, human_intro_profile_noticesInEvalpg_2086_1_mxzunvrf, participantsInEvalpg_2086_1_mxzunvrf, messagesInEvalpg_2086_1_mxzunvrf, human_intro_noticesInEvalpg_2086_1_mxzunvrf, card_linksInEvalpg_2086_1_mxzunvrf } from "./schema";

export const cardsInEvalpg_2086_1_mxzunvrfRelations = relations(cardsInEvalpg_2086_1_mxzunvrf, ({one, many}) => ({
	cardsInEvalpg_2086_1_mxzunvrf_parent_seq: one(cardsInEvalpg_2086_1_mxzunvrf, {
		fields: [cardsInEvalpg_2086_1_mxzunvrf.parent_seq],
		references: [cardsInEvalpg_2086_1_mxzunvrf.seq],
		relationName: "cardsInEvalpg_2086_1_mxzunvrf_parent_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
	cardsInEvalpg_2086_1_mxzunvrfs_parent_seq: many(cardsInEvalpg_2086_1_mxzunvrf, {
		relationName: "cardsInEvalpg_2086_1_mxzunvrf_parent_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
	cardsInEvalpg_2086_1_mxzunvrf_release_card_seq: one(cardsInEvalpg_2086_1_mxzunvrf, {
		fields: [cardsInEvalpg_2086_1_mxzunvrf.release_card_seq],
		references: [cardsInEvalpg_2086_1_mxzunvrf.seq],
		relationName: "cardsInEvalpg_2086_1_mxzunvrf_release_card_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
	cardsInEvalpg_2086_1_mxzunvrfs_release_card_seq: many(cardsInEvalpg_2086_1_mxzunvrf, {
		relationName: "cardsInEvalpg_2086_1_mxzunvrf_release_card_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
	card_attachmentsInEvalpg_2086_1_mxzunvrfs: many(card_attachmentsInEvalpg_2086_1_mxzunvrf),
	card_linksInEvalpg_2086_1_mxzunvrfs_from_seq: many(card_linksInEvalpg_2086_1_mxzunvrf, {
		relationName: "card_linksInEvalpg_2086_1_mxzunvrf_from_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
	card_linksInEvalpg_2086_1_mxzunvrfs_to_seq: many(card_linksInEvalpg_2086_1_mxzunvrf, {
		relationName: "card_linksInEvalpg_2086_1_mxzunvrf_to_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
}));

export const card_attachmentsInEvalpg_2086_1_mxzunvrfRelations = relations(card_attachmentsInEvalpg_2086_1_mxzunvrf, ({one}) => ({
	docsInEvalpg_2086_1_mxzunvrf: one(docsInEvalpg_2086_1_mxzunvrf, {
		fields: [card_attachmentsInEvalpg_2086_1_mxzunvrf.doc_id],
		references: [docsInEvalpg_2086_1_mxzunvrf.id]
	}),
	cardsInEvalpg_2086_1_mxzunvrf: one(cardsInEvalpg_2086_1_mxzunvrf, {
		fields: [card_attachmentsInEvalpg_2086_1_mxzunvrf.card_seq],
		references: [cardsInEvalpg_2086_1_mxzunvrf.seq]
	}),
	card_logInEvalpg_2086_1_mxzunvrf: one(card_logInEvalpg_2086_1_mxzunvrf, {
		fields: [card_attachmentsInEvalpg_2086_1_mxzunvrf.note_id],
		references: [card_logInEvalpg_2086_1_mxzunvrf.id]
	}),
}));

export const docsInEvalpg_2086_1_mxzunvrfRelations = relations(docsInEvalpg_2086_1_mxzunvrf, ({many}) => ({
	card_attachmentsInEvalpg_2086_1_mxzunvrfs: many(card_attachmentsInEvalpg_2086_1_mxzunvrf),
}));

export const card_logInEvalpg_2086_1_mxzunvrfRelations = relations(card_logInEvalpg_2086_1_mxzunvrf, ({many}) => ({
	card_attachmentsInEvalpg_2086_1_mxzunvrfs: many(card_attachmentsInEvalpg_2086_1_mxzunvrf),
}));

export const human_intro_profile_noticesInEvalpg_2086_1_mxzunvrfRelations = relations(human_intro_profile_noticesInEvalpg_2086_1_mxzunvrf, ({one}) => ({
	notificationsInEvalpg_2086_1_mxzunvrf: one(notificationsInEvalpg_2086_1_mxzunvrf, {
		fields: [human_intro_profile_noticesInEvalpg_2086_1_mxzunvrf.notification_id],
		references: [notificationsInEvalpg_2086_1_mxzunvrf.id]
	}),
	participantsInEvalpg_2086_1_mxzunvrf: one(participantsInEvalpg_2086_1_mxzunvrf, {
		fields: [human_intro_profile_noticesInEvalpg_2086_1_mxzunvrf.author_id],
		references: [participantsInEvalpg_2086_1_mxzunvrf.id]
	}),
}));

export const notificationsInEvalpg_2086_1_mxzunvrfRelations = relations(notificationsInEvalpg_2086_1_mxzunvrf, ({many}) => ({
	human_intro_profile_noticesInEvalpg_2086_1_mxzunvrfs: many(human_intro_profile_noticesInEvalpg_2086_1_mxzunvrf),
}));

export const participantsInEvalpg_2086_1_mxzunvrfRelations = relations(participantsInEvalpg_2086_1_mxzunvrf, ({many}) => ({
	human_intro_profile_noticesInEvalpg_2086_1_mxzunvrfs: many(human_intro_profile_noticesInEvalpg_2086_1_mxzunvrf),
}));

export const human_intro_noticesInEvalpg_2086_1_mxzunvrfRelations = relations(human_intro_noticesInEvalpg_2086_1_mxzunvrf, ({one}) => ({
	messagesInEvalpg_2086_1_mxzunvrf: one(messagesInEvalpg_2086_1_mxzunvrf, {
		fields: [human_intro_noticesInEvalpg_2086_1_mxzunvrf.message_id],
		references: [messagesInEvalpg_2086_1_mxzunvrf.id]
	}),
}));

export const messagesInEvalpg_2086_1_mxzunvrfRelations = relations(messagesInEvalpg_2086_1_mxzunvrf, ({many}) => ({
	human_intro_noticesInEvalpg_2086_1_mxzunvrfs: many(human_intro_noticesInEvalpg_2086_1_mxzunvrf),
}));

export const card_linksInEvalpg_2086_1_mxzunvrfRelations = relations(card_linksInEvalpg_2086_1_mxzunvrf, ({one}) => ({
	cardsInEvalpg_2086_1_mxzunvrf_from_seq: one(cardsInEvalpg_2086_1_mxzunvrf, {
		fields: [card_linksInEvalpg_2086_1_mxzunvrf.from_seq],
		references: [cardsInEvalpg_2086_1_mxzunvrf.seq],
		relationName: "card_linksInEvalpg_2086_1_mxzunvrf_from_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
	cardsInEvalpg_2086_1_mxzunvrf_to_seq: one(cardsInEvalpg_2086_1_mxzunvrf, {
		fields: [card_linksInEvalpg_2086_1_mxzunvrf.to_seq],
		references: [cardsInEvalpg_2086_1_mxzunvrf.seq],
		relationName: "card_linksInEvalpg_2086_1_mxzunvrf_to_seq_cardsInEvalpg_2086_1_mxzunvrf_seq"
	}),
}));