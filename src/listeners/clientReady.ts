import { ApplyOptions } from '@sapphire/decorators';
import { Events, Listener } from '@sapphire/framework';
import { catchUp } from '../lib/threads/CatchUpService.js';
import { ScheduledCloseService } from '../lib/ScheduledCloseService.js';

@ApplyOptions<Listener.Options>({
    once: true,
    event: Events.ClientReady,
})
export class ClientReadyListener extends Listener {
    public override async run() {
        const { client } = this.container;

        await catchUp();
        new ScheduledCloseService().start();
        await this.container.client.application?.emojis.fetch();

        this.container.logger.info(`Logged in as ${client.user!.tag} (${client.user!.id})`);
    }
}
