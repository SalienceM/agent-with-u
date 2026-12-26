package demo;

final class CacheDao {
    @Sql("SELECT id FROM flight_cache WHERE id = ?")
    static Flight get(String id) {
        throw new UnsupportedOperationException();
    }

    @Sql("REPLACE INTO flight_cache (id) VALUES (?)")
    static void put(Flight f) {
        throw new UnsupportedOperationException();
    }
}
