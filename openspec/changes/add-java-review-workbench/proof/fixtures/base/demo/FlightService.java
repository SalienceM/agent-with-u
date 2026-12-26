package demo;

final class FlightService {
    static Flight find(String id) {
        return FlightDao.select(id);
    }
}
