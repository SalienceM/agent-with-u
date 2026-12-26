package demo;

final class SyncJob {
    @Scheduled("0 */5 * * * *")
    static void run() {
        SyncService.save(new Flight("CA1234"));
    }
}
