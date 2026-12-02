import { ApplyOptions } from '@sapphire/decorators';
import { Events, Listener } from '@sapphire/framework';
import type { GuildMember, PartialGuildMember } from 'discord.js';

@ApplyOptions<Listener.Options>({
    event: Events.GuildMemberAdd,
})
export class GuildMemberAddListener extends Listener {
    public override async run(member: GuildMember | PartialGuildMember) {
        await this.container.threads.guildMemberAddHandler(member);
    }
}
