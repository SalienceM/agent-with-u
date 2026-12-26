package demo;

final class FlightDao {
    @Sql("SELECT id FROM flight WHERE id = ?")
    static Flight select(String id) {
        throw new UnsupportedOperationException();
    }

    @Sql("REPLACE INTO flight (id) VALUES (?)")
    static void upsert(Flight f) {
        throw new UnsupportedOperationException();
    }
}
