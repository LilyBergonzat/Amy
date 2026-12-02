import { container } from '@sapphire/framework';
import { Prisma, type Thread, ThreadOpen } from '../../generated/prisma/client.js';
import {
    type Attachment,
    type GuildMember,
    type Message,
    MessageReferenceType,
    type PartialGuildMember,
    type User,
} from 'discord.js';
import { ThreadPostService } from './ThreadPostService.js';
import { getSendableChannel } from '../utils/discord.js';
import { ThreadLogService } from './ThreadLogService.js';
import { buildStickersData, saveAttachment } from './ThreadAttachmentService.js';
import { buildMentionsData } from '../utils/mention.js';

export const computeUserData = async (user: User): Promise<UserData> => {
    const guild = await container.settings.getInboxServer();
    const member = await guild?.members.fetch(user.id).catch(() => null);

    return {
        ...user.toJSON()!,
        displayName: member?.displayName ?? user.displayName,
        displayAvatarURL:
            member?.displayAvatarURL({ forceStatic: true }) ?? user.displayAvatarURL({ forceStatic: true }),
        displayAvatarURLAnimated: member?.displayAvatarURL() ?? user.displayAvatarURL(),
    } as UserData;
};

export type UserData = {
    id: string;
    bot: boolean;
    system: boolean;
    flags: number;
    username: string;
    globalName: string;
    discriminator: string;
    avatar: string | null;
    banner: null;
    accentColor: null;
    avatarDecoration: null;
    avatarDecorationData: {
        asset: string;
        skuId: string;
    } | null;
    collectibles: {
        nameplate: {
            skuId: string;
            asset: string;
            label: string;
            palette: string;
        };
    } | null;
    primaryGuild: {
        identityGuildId: string;
        identityEnabled: boolean;
        tag: string;
        badge: string;
    } | null;
    createdTimestamp: number;
    defaultAvatarURL: string;
    hexAccentColor: null;
    tag: string | null;
    avatarURL: string;
    bannerURL: null;
    guildTagBadgeURL: string | null;
    displayName: string;
    displayAvatarURL: string;
    displayAvatarURLAnimated: string;
};

export type ThreadWithMessages = Prisma.ThreadGetPayload<{
    include: { messages: true };
}>;

export type OpenThreadResult = {
    thread: ThreadWithMessages | null;
    created: boolean;
};

export type ThreadMessageWithThread = Prisma.ThreadMessageGetPayload<{
    include: { thread: true };
}>;

export type ThreadWithMessagesAndAttachments = Prisma.ThreadGetPayload<{
    include: { messages: { include: { attachments: true } } };
}>;

export type ThreadWithMessagesAndAttachmentsAndEdits = Prisma.ThreadGetPayload<{
    include: { messages: { include: { attachments: true; edits: { orderBy: { createdAt: 'asc' } } } } };
}>;

export class ThreadService {
    private static instance: ThreadService;

    private postService!: ThreadPostService;
    private logService!: ThreadLogService;
    private readonly recipientLocks: Map<string, Promise<unknown>> = new Map();

    public constructor() {
        if (ThreadService.instance) {
            return ThreadService.instance;
        }

        this.postService = new ThreadPostService();
        this.logService = new ThreadLogService();
        ThreadService.instance = this;
    }

    public async getOpenThread(
        recipient: User,
        openedBy?: User | null,
        repairIfBroken = true,
    ): Promise<ThreadWithMessages | null> {
        const thread = await container.prisma.thread.findUnique({
            where: {
                idRecipient_isOpen: {
                    idRecipient: recipient.id,
                    isOpen: ThreadOpen.OPEN,
                },
            },
            include: { messages: true },
        });

        return thread ? this.ensureValidThread(thread, recipient, openedBy, repairIfBroken) : null;
    }

    public async getThreads(recipient: User): Promise<Thread[]> {
        return container.prisma.thread.findMany({ where: { idRecipient: recipient.id } });
    }

    public async getOpenThreadOrCreate(recipient: User, openedBy: User): Promise<OpenThreadResult> {
        return this.withRecipientLock(recipient.id, async (): Promise<OpenThreadResult> => {
            const existingThread = await this.getOpenThread(recipient, openedBy);

            if (existingThread) {
                return { thread: existingThread, created: false };
            }

            return { thread: await this.createThread(recipient, openedBy), created: true };
        });
    }

    public async getThreadMessageFromMessage(
        messageId: string,
        inGuild: boolean,
    ): Promise<ThreadMessageWithThread | null> {
        return container.prisma.threadMessage.findFirst({
            where: {
                deletedAt: null,
                ...(inGuild ?
                    {
                        OR: [
                            { idMirrorMessage: messageId, internal: false },
                            { idMessage: messageId, internal: true },
                        ],
                    }
                :   { idMessage: messageId, idStaff: null, internal: false }),
            },
            include: { thread: true },
        });
    }

    public async createThread(user: User, openedBy: User | null): Promise<ThreadWithMessages | null> {
        const category = await container.settings.getInboxCategory();

        if (!category) {
            return null;
        }

        const channel = await category.guild.channels
            .create({
                parent: category,
                name: `↳${user.username}`,
            })
            .catch((e) => container.logger.error(e));

        if (!channel) {
            return null;
        }

        try {
            await channel.lockPermissions();
        } catch (e) {
            container.logger.error(e);
            await channel.delete().catch((error) => container.logger.error(error));
            return null;
        }

        let thread: ThreadWithMessages;

        try {
            thread = await container.prisma.thread.create({
                data: {
                    idOpenedBy: openedBy?.id,
                    openedByData: openedBy ? JSON.stringify(await computeUserData(openedBy)) : null,
                    openedByUser: user.id === openedBy?.id,
                    idRecipient: user.id,
                    recipientData: JSON.stringify(await computeUserData(user)),
                    isOpen: ThreadOpen.OPEN,
                    idChannel: channel.id,
                },
                include: { messages: true },
            });
        } catch (error) {
            await channel.delete().catch((deleteError) => container.logger.error(deleteError));

            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                container.logger.warn(`Thread for ${user.id} was created concurrently, using the existing one.`);
                return this.getOpenThread(user, openedBy);
            }

            throw error;
        }

        await channel.send(`This is the start of the modmail thread with ${user.toString()}`);

        const newThreadPing = await container.settings.get('new-thread-ping');
        const newThreadMessage = await container.settings.get('new-thread-message');

        if (user.id === openedBy?.id && (newThreadPing || newThreadMessage)) {
            await channel.send(`${newThreadPing ? `<@&${newThreadPing}>` : ''}\n${newThreadMessage ?? ''}`);
        }

        return thread;
    }

    public async getThreadByChannel(channelId: string) {
        return container.prisma.thread.findUnique({
            where: {
                idChannel: channelId,
            },
        });
    }

    public async saveInternalMessage(thread: Thread, message: Message) {
        const mentionsData = JSON.stringify(await buildMentionsData(message.content));

        return await container.prisma.threadMessage.create({
            data: {
                idMessage: message.id,
                idThread: thread.id,
                idStaff: String(message.author.id),
                messageData: JSON.stringify(message.toJSON()),
                senderData: JSON.stringify(await computeUserData(message.author)),
                contents: message.content,
                stickersData: JSON.stringify(await buildStickersData(message)),
                mentionsData,
                ...(await this.getAttachmentData(thread.id, [...message.attachments.values()])),
                internal: true,
                edits: {
                    create: {
                        contents: message.content,
                        mentionsData,
                    },
                },
            },
        });
    }

    public async saveUserMessage(thread: Thread, message: Message, transferredMessage: Message) {
        const messageData =
            message.reference?.type === MessageReferenceType.Forward ? message.messageSnapshots.first() : message;
        const mentionsData = JSON.stringify(await buildMentionsData(messageData?.content));

        return await container.prisma.threadMessage.create({
            data: {
                idMessage: message.id,
                idThread: thread.id,
                idTransferredMessage: transferredMessage.id,
                messageData: JSON.stringify(message.toJSON()),
                senderData: JSON.stringify(await computeUserData(message.author)),
                contents: messageData?.content ?? '',
                stickersData: JSON.stringify(await buildStickersData(messageData)),
                mentionsData,
                ...(await this.getAttachmentData(thread.id, [...(messageData?.attachments.values() ?? [])])),
                forwarded: message.reference?.type === MessageReferenceType.Forward,
                internal: false,
                edits: {
                    create: {
                        contents: messageData?.content ?? '',
                        mentionsData,
                    },
                },
            },
        });
    }

    public async saveStaffMessage(
        thread: Thread,
        contents: string | null,
        staff: User,
        transferredMessage: Message,
        mirrorMessage: Message | null,
        anonymous: boolean,
        message?: Message,
    ) {
        const mentionsData = JSON.stringify(await buildMentionsData(contents));

        return await container.prisma.threadMessage.create({
            data: {
                idMessage: message?.id,
                idThread: thread.id,
                idStaff: staff.id,
                idTransferredMessage: transferredMessage.id,
                idMirrorMessage: mirrorMessage?.id,
                messageData: message ? JSON.stringify(message.toJSON()) : null,
                senderData: JSON.stringify(await computeUserData(staff)),
                contents: contents ?? '',
                stickersData: message ? JSON.stringify(await buildStickersData(message)) : undefined,
                mentionsData,
                ...(message ? await this.getAttachmentData(thread.id, [...message.attachments.values()]) : {}),
                internal: false,
                anonymous,
                edits: {
                    create: {
                        contents: contents ?? '',
                        mentionsData,
                    },
                },
            },
        });
    }

    public async sendMessageFromUser(thread: Thread, message: Message) {
        const transferredMessage = await this.postService.postUserMessage(thread, message);

        if (!transferredMessage) {
            return null;
        }

        await this.saveUserMessage(thread, message, transferredMessage);
        await this.maybeCancelScheduledClose(thread);

        return transferredMessage;
    }

    public async sendMessageFromStaff(
        thread: Thread,
        contents: string | null,
        staff: GuildMember,
        message?: Message,
        anonymousOverride?: boolean,
    ) {
        const { sent, mirror, error, discordError } = await this.postService.postStaffMessage(
            thread,
            contents,
            staff,
            message,
            anonymousOverride,
        );

        if (!sent || error) {
            return { sent, mirror, error, discordError };
        }

        await this.saveStaffMessage(
            thread,
            contents,
            staff.user,
            sent,
            mirror ?? null,
            await container.settings.isAnonymous(anonymousOverride),
            message,
        );

        if (mirror) {
            await message?.delete();
        }

        await this.maybeCancelScheduledClose(thread);

        return { sent, mirror, error, discordError };
    }

    public async closeThread(thread: Thread, delay?: number | null) {
        const channel = await this.getThreadChannel(thread);

        if (delay) {
            await container.prisma.thread.update({
                where: { id: thread.id },
                data: { scheduledClose: new Date(Date.now() + delay) },
            });

            void channel?.setName(channel.name.replace('↳', '⌛')).catch((error) => container.logger.error(error));

            return;
        }

        await container.prisma.thread.update({
            where: { id: thread.id },
            data: { closedAt: new Date(), isOpen: null, scheduledClose: null, idChannel: null },
        });

        if (!channel) {
            container.logger.warn(`Tried to close thread ${thread.id} and failed: could not fetch thread channel.`);
        }

        const channelId = channel?.id;

        await channel?.delete('Thread closed.');
        await this.logService.logClosedThread(thread, channelId);
    }

    public async getThreadChannel(thread: Thread) {
        return getSendableChannel(thread.idChannel);
    }

    public async updateThreadMessage(threadMessage: ThreadMessageWithThread, contents: string, editorId: string) {
        if (threadMessage.thread.isOpen === ThreadOpen.OPEN) {
            await this.postService.updateThreadMessage(threadMessage, contents);
        }

        const mentionsData = JSON.stringify(await buildMentionsData(contents));

        await container.prisma.threadMessage.update({
            where: { id: threadMessage.id },
            data: {
                contents,
                mentionsData,
                editedAt: new Date(),
                edits: {
                    create: {
                        idEditor: editorId,
                        contents,
                        mentionsData,
                    },
                },
            },
        });
    }

    public async deleteThreadMessage(threadMessage: ThreadMessageWithThread) {
        if (threadMessage.thread.isOpen === ThreadOpen.OPEN) {
            await this.postService.deleteThreadMessage(threadMessage);
        }

        await container.prisma.threadMessage.update({
            data: { deletedAt: new Date() },
            where: { id: threadMessage.id },
        });
    }

    public async maybeCancelScheduledClose(thread: Thread) {
        if (thread.isOpen !== ThreadOpen.OPEN || !thread.scheduledClose) {
            return;
        }

        const channel = await this.getThreadChannel(thread);

        await container.prisma.thread.update({
            data: { scheduledClose: null },
            where: { id: thread.id },
        });

        void channel?.setName(channel.name.replace('⌛', '↳')).catch((error) => container.logger.error(error));

        thread.scheduledClose = null;

        await channel?.send('Canceling scheduled close.').catch((error) => container.logger.error(error));
    }

    public async guildMemberRemoveHandler(member: GuildMember | PartialGuildMember) {
        const guildId = await container.settings.get('inbox-server');

        if (member.guild.id !== guildId) {
            return;
        }

        const thread = await this.getOpenThread(member.user, undefined, false);
        const channel = thread ? await this.getThreadChannel(thread) : null;

        if (!channel) {
            return;
        }

        await channel.send(`User is **no longer** on the server.`);
    }

    public async guildMemberAddHandler(member: GuildMember | PartialGuildMember) {
        const guildId = await container.settings.get('inbox-server');

        if (member.guild.id !== guildId) {
            return;
        }

        const thread = await this.getOpenThread(member.user, undefined, false);
        const channel = thread ? await this.getThreadChannel(thread) : null;

        if (!channel) {
            return;
        }

        await channel.send(`User is **back** on the server.`);
    }

    private async getAttachmentData(threadId: string, attachments: Attachment[]) {
        const data =
            attachments.length > 0 ?
                (await Promise.all(attachments.map((attachment) => saveAttachment(threadId, attachment)))).filter(
                    (attachment) => attachment !== undefined,
                )
            :   [];

        return data.length > 0 ? { attachments: { create: data } } : {};
    }

    private async withRecipientLock<T>(recipientId: string, callback: () => Promise<T>): Promise<T> {
        const previous = this.recipientLocks.get(recipientId) ?? Promise.resolve();
        const current = previous.catch(() => undefined).then(callback);

        this.recipientLocks.set(recipientId, current);

        try {
            return await current;
        } finally {
            if (this.recipientLocks.get(recipientId) === current) {
                this.recipientLocks.delete(recipientId);
            }
        }
    }

    private async ensureValidThread(
        thread: ThreadWithMessages,
        recipient: User,
        openedBy?: User | null,
        repairIfBroken = true,
    ): Promise<ThreadWithMessages | null> {
        const channel = await getSendableChannel(thread.idChannel);
        let fixedThread: ThreadWithMessages | null = thread;

        if (!channel) {
            if (!repairIfBroken) {
                return null;
            }

            const openedByUser =
                openedBy ??
                (thread.idOpenedBy ? await container.client.users.fetch(thread.idOpenedBy).catch(() => null) : null);

            await this.closeThread(thread);
            fixedThread = await this.createThread(recipient, openedByUser);
        }

        return fixedThread;
    }
}
