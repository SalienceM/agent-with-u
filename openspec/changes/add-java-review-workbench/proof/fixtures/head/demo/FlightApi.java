package demo;

final class FlightApi {
    @GetMapping("/flights/{id}")
    static Flight get(String id) {
        return FlightService.find(id);
    }
}
