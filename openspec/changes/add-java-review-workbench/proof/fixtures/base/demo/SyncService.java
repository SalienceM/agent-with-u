package demo;

final class SyncService {
    static void save(Flight row) {
        FlightDao.upsert(row);
    }
}
